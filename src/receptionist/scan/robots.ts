export type RobotsDecision = { allowed: boolean; crawlDelaySeconds: number };

type Rule = { allow: boolean; path: string };
type Group = { agents: string[]; rules: Rule[]; crawlDelay?: number };

/**
 * A small RFC 9309 reader. The longest matching path wins. An equal-length
 * Allow beats Disallow. A missing file means crawling is allowed.
 */
export function parseRobots(body: string): Group[] {
  const groups: Group[] = [];
  let current: Group | undefined;
  for (const line of body.split(/\r?\n/)) {
    const stripped = line.replace(/#.*$/, "").trim();
    if (!stripped) continue;
    const split = stripped.indexOf(":");
    if (split < 0) continue;
    const field = stripped.slice(0, split).trim().toLowerCase();
    const value = stripped.slice(split + 1).trim();
    if (field === "user-agent") {
      if (!current || current.rules.length > 0 || current.crawlDelay != null) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      continue;
    }
    if (!current) continue;
    if (field === "allow") current.rules.push({ allow: true, path: value });
    if (field === "disallow") current.rules.push({ allow: false, path: value });
    if (field === "crawl-delay") {
      const seconds = Number(value);
      if (Number.isFinite(seconds) && seconds >= 0) current.crawlDelay = seconds;
    }
  }
  return groups;
}

export function robotsDecision(body: string, userAgent: string, path: string): RobotsDecision {
  const groups = parseRobots(body);
  const agent = userAgent.toLowerCase();
  const product = agent.split("/")[0] ?? agent;
  const specific = groups.filter((group) => group.agents.some((name) => name !== "*" && (agent.includes(name) || product === name)));
  const chosen = specific.length > 0 ? specific : groups.filter((group) => group.agents.includes("*"));
  let crawlDelay = 0;
  let winner: { allow: boolean; length: number } | undefined;
  for (const group of chosen) {
    if (group.crawlDelay != null) crawlDelay = Math.max(crawlDelay, group.crawlDelay);
    for (const rule of group.rules) {
      if (!rule.path) continue;
      if (!pathMatches(path, rule.path)) continue;
      const length = rule.path.length;
      if (!winner || length > winner.length || (length === winner.length && rule.allow)) {
        winner = { allow: rule.allow, length };
      }
    }
  }
  return { allowed: winner ? winner.allow : true, crawlDelaySeconds: crawlDelay };
}

function pathMatches(path: string, rule: string): boolean {
  if (rule === "/") return true;
  const pattern = rule.endsWith("$") ? rule.slice(0, -1) : rule;
  if (rule.endsWith("$")) return path === pattern;
  if (pattern.endsWith("*")) return path.startsWith(pattern.slice(0, -1));
  return path.startsWith(pattern);
}

export function sitemapUrls(xml: string): string[] {
  const found: string[] = [];
  for (const match of xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)) {
    if (match[1]) found.push(match[1]);
  }
  return found;
}
