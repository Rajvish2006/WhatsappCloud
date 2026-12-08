/**
 * Server-side bot rule matching (pure, no I/O).
 * Mirrors the browser's old behaviour (EXACT / STARTS_WITH / CONTAINS over a keyword list) with
 * two safety fixes: blank keywords never match (an empty string "is contained" in every message),
 * and the rule's case_sensitive flag is honoured.
 */

export interface BotRuleRow {
  id: string;
  name?: string | null;
  priority?: number | null;
  trigger_type?: string | null;
  trigger_text?: string | null;
  keywords?: unknown;
  case_sensitive?: boolean | null;
  action_type?: string | null;
  reply_text?: string | null;
  response_text?: string | null;
  hit_count?: number | null;
  is_active?: boolean | null;
  status?: string | null;
}

export function ruleKeywords(rule: BotRuleRow): string[] {
  let list: string[] = [];
  if (Array.isArray(rule.keywords)) list = rule.keywords.map((k) => String(k ?? ''));
  if (list.length === 0 && rule.trigger_text) list = String(rule.trigger_text).split(',');
  return list.map((k) => k.trim()).filter(Boolean);
}

export function ruleReply(rule: BotRuleRow): string {
  return String(rule.reply_text || rule.response_text || '').trim();
}

export function isRuleEligible(rule: BotRuleRow): boolean {
  if (rule.is_active === false) return false;
  if (rule.status && String(rule.status).toLowerCase() !== 'active') return false;
  const action = String(rule.action_type || 'SEND_TEXT').toUpperCase();
  if (action !== 'SEND_TEXT') return false;
  return ruleReply(rule).length > 0 && ruleKeywords(rule).length > 0;
}

export function ruleMatches(rule: BotRuleRow, text: string): boolean {
  const keywords = ruleKeywords(rule);
  if (keywords.length === 0) return false;
  const cs = Boolean(rule.case_sensitive);
  const haystack = cs ? text.trim() : text.trim().toLowerCase();
  const needles = keywords.map((k) => (cs ? k : k.toLowerCase()));
  const type = String(rule.trigger_type || 'CONTAINS').toUpperCase();

  if (type === 'EXACT') return needles.some((k) => haystack === k);
  if (type === 'STARTS_WITH') return needles.some((k) => haystack.startsWith(k));
  return needles.some((k) => haystack.includes(k));
}

/** First matching eligible rule by ascending priority (lower number = higher priority), then name for stability. */
export function pickBotRule(rules: BotRuleRow[], text: string): BotRuleRow | null {
  if (!text || !text.trim()) return null;
  const ordered = rules
    .filter(isRuleEligible)
    .sort((a, b) => (a.priority ?? 10) - (b.priority ?? 10) || String(a.name || a.id).localeCompare(String(b.name || b.id)));
  return ordered.find((r) => ruleMatches(r, text)) || null;
}
