import { requestJira } from "@forge/bridge";
import type {
  EdgeDefinition,
  ElementsDefinition,
  NodeDefinition,
} from "cytoscape";

interface IssueLink {
  type: {
    name: string;
  };
  inwardIssue?: LinkedIssue;
  outwardIssue?: LinkedIssue;
}

interface IssueStatus {
  name: string;
  statusCategory?: {
    colorName: string;
  };
}

interface LinkedIssue {
  key: string;
  fields: {
    status: IssueStatus;
    issuetype?: { name: string };
  };
}

interface Issue {
  key: string;
  fields: {
    status: IssueStatus;
    issuetype: { name: string };
    issuelinks: IssueLink[];
  };
}

interface ParsedLink {
  type: string;
  dir: "in" | "out";
  root: string;
  other: LinkedIssue;
}

export interface ParsedIssue {
  key: string;
  status: string;
  type: string;
  colour: string;
  flagged: boolean;
  isRoot: boolean;
}

const BLOCKS = "Blocks";

const parseLink = (root: string, link: IssueLink): ParsedLink | undefined => {
  const other = link.inwardIssue ?? link.outwardIssue;

  if (!other) {
    return undefined;
  }

  return {
    type: link.type.name,
    dir: link.inwardIssue ? "in" : "out",
    root: root,
    other,
  };
};

const isFlagged = (issue: LinkedIssue): boolean =>
  Object.entries(issue.fields).some(
    ([key, val]) =>
      key.includes("custom") && JSON.stringify(val).includes("Impediment"),
  );

const parseIssue = (issue: LinkedIssue, rootKey: string): ParsedIssue => ({
  key: issue.key,
  status: issue.fields.status.name,
  type: issue.fields.issuetype?.name ?? "",
  colour: issue.fields.status.statusCategory?.colorName ?? "",
  flagged: isFlagged(issue),
  isRoot: issue.key === rootKey,
});

const issueLinks = (issue: Issue): ParsedLink[] =>
  issue.fields.issuelinks
    .map((l) => parseLink(issue.key, l))
    .filter((l): l is ParsedLink => l !== undefined);

const longer = (a: string[], b: string[]): string[] =>
  b.length > a.length ? b : a;

// Tarjan's algorithm, sinks first
const stronglyConnectedComponents = (
  outgoing: Map<string, EdgeDefinition[]>,
): string[][] => {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const found: string[][] = [];

  const visit = (node: string): void => {
    index.set(node, index.size);
    low.set(node, index.get(node)!);
    stack.push(node);
    onStack.add(node);

    (outgoing.get(node) ?? []).forEach(({ data: { target } }) => {
      if (!index.has(target)) {
        visit(target);
        low.set(node, Math.min(low.get(node)!, low.get(target)!));
      } else if (onStack.has(target)) {
        low.set(node, Math.min(low.get(node)!, index.get(target)!));
      }
    });

    if (low.get(node) === index.get(node)) {
      const component = stack.splice(stack.lastIndexOf(node));
      component.forEach((n) => onStack.delete(n));
      found.push(component);
    }
  };

  [...outgoing.keys()].forEach((n) => index.has(n) || visit(n));
  return found;
};

// Longest path, ignoring edges inside a cycle
const longestPath = (edges: EdgeDefinition[]): Set<string> => {
  const outgoing = edges.reduce(
    (m, e) => m.set(e.data.source, [...(m.get(e.data.source) ?? []), e]),
    new Map<string, EdgeDefinition[]>(),
  );
  const components = stronglyConnectedComponents(outgoing);
  const componentOf = new Map(
    components.flatMap((c, i) => c.map((n) => [n, i])),
  );
  const inCycle = (e: EdgeDefinition): boolean =>
    componentOf.get(e.data.source) === componentOf.get(e.data.target);

  const paths = components.flat().reduce(
    (acc, node) =>
      acc.set(
        node,
        (outgoing.get(node) ?? [])
          .filter((e) => !inCycle(e))
          .map((e) => [e.data.id!, ...acc.get(e.data.target)!])
          .reduce(longer, []),
      ),
    new Map<string, string[]>(),
  );

  return new Set([...paths.values()].reduce(longer, []));
};

const criticalEdges = (
  issues: ParsedIssue[],
  edges: EdgeDefinition[],
): Set<string> => {
  const done = new Set(
    issues.filter((i) => i.colour === "green").map((i) => i.key),
  );
  return longestPath(
    edges.filter(
      (e) =>
        e.data.label === BLOCKS &&
        !done.has(e.data.source) &&
        !done.has(e.data.target),
    ),
  );
};

const toEdge = ({ type, dir, root, other }: ParsedLink): EdgeDefinition => {
  const [source, target] =
    dir === "out" ? [root, other.key] : [other.key, root];
  return {
    data: { id: `${source}_${type}_${target}`, source, target, label: type },
  };
};

const toElements = (issues: Issue[], rootKey: string): ElementsDefinition => {
  const links = issues.flatMap(issueLinks);
  const known = new Set(issues.map((i) => i.key));
  const linkedOnly = links.map((l) => l.other).filter((o) => !known.has(o.key));
  const parsed = [
    ...new Map(
      [...issues, ...linkedOnly].map((i) => [i.key, parseIssue(i, rootKey)]),
    ).values(),
  ];

  const nodes: NodeDefinition[] = parsed.map((i) => ({
    data: { id: i.key, ...i },
  }));

  const edges = [
    ...new Map(links.map(toEdge).map((e) => [e.data.id, e])).values(),
  ];
  const critical = criticalEdges(parsed, edges);

  return {
    nodes,
    edges: edges.map((e) => ({
      data: { ...e.data, critical: critical.has(e.data.id!) },
    })),
  };
};

const postJson = (path: string, body: unknown) =>
  requestJira(path, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

const chunk = <T>(xs: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(xs.length / size) }, (_, i) =>
    xs.slice(i * size, (i + 1) * size),
  );

const bulkFetch = async (
  keys: string[],
  fields: string[],
): Promise<Issue[]> => {
  try {
    const response = await postJson(`/rest/api/3/issue/bulkfetch`, {
      issueIdsOrKeys: keys,
      fields,
    });
    return response.ok ? (await response.json()).issues : [];
  } catch (e) {
    console.log(e);
    return [];
  }
};

const getIssues = async (keys: string[], fields: string[]): Promise<Issue[]> =>
  (await Promise.all(chunk(keys, 100).map((c) => bulkFetch(c, fields)))).flat();

const issueFields = async (): Promise<string[]> => {
  const response = await requestJira(`/rest/api/3/field`);
  const all: { id: string; name: string }[] = response.ok
    ? await response.json()
    : [];
  return [
    "status",
    "issuetype",
    "issuelinks",
    ...all.filter((f) => f.name === "Flagged").map((f) => f.id),
  ];
};

const getEpicIssues = async (
  epicKey: string,
  fields: string[],
  nextPageToken?: string,
): Promise<Issue[]> => {
  const response = await postJson(`/rest/api/3/search/jql`, {
    fields,
    jql: `parentEpic = ${epicKey} OR parent = ${epicKey}`,
    maxResults: 100,
    nextPageToken,
  });
  const page = await response.json();

  return page.nextPageToken
    ? [
        ...page.issues,
        ...(await getEpicIssues(epicKey, fields, page.nextPageToken)),
      ]
    : page.issues;
};

const isEpic = (issue: Issue): boolean =>
  issue.fields.issuetype.name === "Epic";

const traverseIssues = async (
  roots: Issue[],
  fields: string[],
): Promise<Issue[]> => {
  const visit = async (
    frontier: Issue[],
    seen: Set<string>,
    found: Issue[],
  ): Promise<Issue[]> => {
    const next = [
      ...new Set(
        frontier.flatMap((i) =>
          issueLinks(i)
            .filter((l) => l.type === BLOCKS)
            .map((l) => l.other.key),
        ),
      ),
    ].filter((k) => !seen.has(k));
    if (next.length === 0) {
      return found;
    }

    const fetched = await getIssues(next, fields);

    return visit(fetched, new Set([...seen, ...next]), [...found, ...fetched]);
  };

  return visit(roots, new Set(roots.map((i) => i.key)), roots);
};

export const makeGraph = async (
  rootKey: string,
): Promise<ElementsDefinition> => {
  const [fields, roots] = await Promise.all([
    issueFields(),
    getIssues([rootKey], ["*navigable"]),
  ]);
  const issues = roots.some(isEpic)
    ? await getEpicIssues(rootKey, fields)
    : await traverseIssues(roots, fields);

  return toElements(issues, rootKey);
};
