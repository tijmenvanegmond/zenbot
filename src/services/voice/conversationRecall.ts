import { getDb, voiceLogDays } from "../db";
import { topicQuery } from "../memories";

/**
 * Conversation recall: "what did Osha say about the raid last week?" Searches
 * the stored voice lines (db.ts, voice_lines) and returns excerpts - each hit
 * with the lines around it, so the answer comes with its context, not one
 * line torn out of the conversation.
 *
 * When nothing matches, the search loosens one filter at a time (when, then
 * who) and says what it dropped, so Zenbot can answer "not yesterday - but on
 * Monday Osha said...".
 */

export interface VoiceLine {
  id: number;
  speaker: string;
  /** Discord user ID; "zenbot" for Zenbot's own lines */
  speakerId: string | null;
  text: string;
  at: number;
}

export interface TimeRange {
  from: number;
  to: number;
  /** How the range was asked for, e.g. "yesterday" */
  label: string;
}

export interface RecallQuery {
  guildId: string;
  /** Topic words: "the raid", "pizza" */
  topic?: string;
  /** Speakers by user ID ("zenbot" for Zenbot) */
  speakerIds?: string[];
  when?: TimeRange;
}

export interface RecallResult {
  excerpts: VoiceLine[][];
  /** Filters dropped to find anything: "when", "who" */
  relaxed: ("when" | "who")[];
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/**
 * Lines around a hit, and how far apart lines may be to count as "around".
 * More after than before: the answer comes after the topic is raised
 * ("raid on friday?" ... "deal, nine o'clock then").
 */
const CONTEXT_BEFORE = 2;
const CONTEXT_AFTER = 4;
const CONTEXT_WINDOW_MS = 3 * MINUTE;
const MAX_EXCERPTS = 5;
const MAX_LINES = 30;

// ===== TIME =====

const startOfDay = (t: number): number => {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

const WEEKDAYS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];
const UNITS: Record<string, number> = {
  minute: MINUTE,
  min: MINUTE,
  hour: HOUR,
  day: DAY,
  week: 7 * DAY,
};

/**
 * "yesterday", "last tuesday", "3 days ago", "this week", "past 2 hours"...
 * in local time (TZ). null when there's no time in it.
 */
export const parseWhen = (text: string, now = Date.now()): TimeRange | null => {
  const t = text.toLowerCase().trim();
  const today = startOfDay(now);
  const range = (from: number, to: number) => ({ from, to, label: t });

  if (/\b(just now|a (moment|minute) ago|earlier|recently)\b/.test(t)) {
    return range(now - (t.includes("earlier") ? 12 * HOUR : 30 * MINUTE), now);
  }
  if (/\blast night\b/.test(t)) {
    return range(today - 6 * HOUR, today + 6 * HOUR);
  }
  if (/\bthis morning\b/.test(t)) return range(today, today + 12 * HOUR);
  if (/\bthis (afternoon|evening)\b|\btonight\b/.test(t)) {
    return range(today + 12 * HOUR, now);
  }
  if (/\btoday\b/.test(t)) return range(today, now);
  if (/\byesterday\b/.test(t)) return range(today - DAY, today);

  // "past/last 3 days", "the last hour"
  const span = t.match(
    /\b(?:past|last)\s+(\d+|an?|few)?\s*(minute|min|hour|day|week)s?\b/,
  );
  if (span) {
    const n =
      span[1] && /\d/.test(span[1])
        ? Number(span[1])
        : span[1] === "few"
          ? 3
          : 1;
    if (span[2] === "week" && !span[1]) {
      // "last week": the previous calendar week (Monday to Monday)
      const monday = today - ((new Date(today).getDay() + 6) % 7) * DAY;
      return range(monday - 7 * DAY, monday);
    }
    return range(now - n * UNITS[span[2]], now);
  }
  if (/\bthis week\b/.test(t)) {
    return range(today - ((new Date(today).getDay() + 6) % 7) * DAY, now);
  }

  // "3 days ago": that whole day; "2 hours ago": around then
  const ago = t.match(
    /\b(\d+|an?|a few)\s*(minute|min|hour|day|week)s?\s+ago\b/,
  );
  if (ago) {
    const n = /\d/.test(ago[1]) ? Number(ago[1]) : ago[1] === "a few" ? 3 : 1;
    const unit = UNITS[ago[2]];
    if (unit >= DAY) {
      const day = startOfDay(now - n * unit);
      return range(day, day + (unit === DAY ? DAY : 7 * DAY));
    }
    return range(now - n * unit - unit, now - n * unit + unit);
  }

  // "tuesday", "on tuesday", "last tuesday": the most recent one (today counts)
  const weekday = WEEKDAYS.findIndex((day) =>
    new RegExp(`\\b${day}\\b`).test(t),
  );
  if (weekday >= 0) {
    let back = (new Date(today).getDay() - weekday + 7) % 7;
    if (back === 0 && /\blast\b/.test(t)) back = 7;
    const day = today - back * DAY;
    return range(day, day + DAY);
  }
  return null;
};

// ===== SEARCH =====

interface LineRow {
  id: number;
  speaker: string;
  speaker_id: string | null;
  text: string;
  at: number;
}

const toLine = (row: LineRow): VoiceLine => ({
  id: row.id,
  speaker: row.speaker,
  speakerId: row.speaker_id,
  text: row.text,
  at: row.at,
});

/** Filters as SQL: "AND v.at >= ? ..." with its parameters */
const filters = (q: RecallQuery) => {
  const clauses: string[] = ["v.guild_id = ?"];
  const params: (string | number)[] = [q.guildId];
  if (q.when) {
    clauses.push("v.at >= ? AND v.at < ?");
    params.push(q.when.from, q.when.to);
  }
  if (q.speakerIds && q.speakerIds.length > 0) {
    clauses.push(`v.speaker_id IN (${q.speakerIds.map(() => "?").join(", ")})`);
    params.push(...q.speakerIds);
  }
  return { where: clauses.join(" AND "), params };
};

/** Hits, best first: topic matches (bm25), or without a topic the latest lines */
const findHits = (q: RecallQuery): VoiceLine[] => {
  const { where, params } = filters(q);
  const db = getDb();
  if (q.topic) {
    const match = topicQuery(q.topic);
    if (!match) return [];
    try {
      return (
        db
          .prepare(
            `SELECT v.* FROM voice_lines_fts
             JOIN voice_lines v ON v.id = voice_lines_fts.rowid
             WHERE voice_lines_fts MATCH ? AND ${where}
             ORDER BY bm25(voice_lines_fts) LIMIT 30`,
          )
          .all(match, ...params) as unknown as LineRow[]
      ).map(toLine);
    } catch {
      return [];
    }
  }
  return (
    db
      .prepare(
        `SELECT v.* FROM voice_lines v WHERE ${where} ORDER BY v.at DESC LIMIT 12`,
      )
      .all(...params) as unknown as LineRow[]
  ).map(toLine);
};

/** The hit with the lines around it, if they're close in time */
const withContext = (guildId: string, hit: VoiceLine): VoiceLine[] => {
  const db = getDb();
  const before = (
    db
      .prepare(
        "SELECT * FROM voice_lines WHERE guild_id = ? AND at >= ? AND id < ? ORDER BY id DESC LIMIT ?",
      )
      .all(
        guildId,
        hit.at - CONTEXT_WINDOW_MS,
        hit.id,
        CONTEXT_BEFORE,
      ) as unknown as LineRow[]
  )
    .map(toLine)
    .reverse();
  const after = (
    db
      .prepare(
        "SELECT * FROM voice_lines WHERE guild_id = ? AND at <= ? AND id > ? ORDER BY id LIMIT ?",
      )
      .all(
        guildId,
        hit.at + CONTEXT_WINDOW_MS,
        hit.id,
        CONTEXT_AFTER,
      ) as unknown as LineRow[]
  ).map(toLine);
  return [...before, hit, ...after];
};

/** Merge excerpts that overlap or touch, keeping the order of the first */
const mergeExcerpts = (excerpts: VoiceLine[][]): VoiceLine[][] => {
  const merged: VoiceLine[][] = [];
  for (const excerpt of excerpts) {
    const ids = new Set(excerpt.map((l) => l.id));
    const target = merged.find((m) =>
      m.some((l) => ids.has(l.id) || ids.has(l.id - 1) || ids.has(l.id + 1)),
    );
    if (!target) {
      merged.push([...excerpt]);
      continue;
    }
    for (const line of excerpt) {
      if (!target.some((l) => l.id === line.id)) target.push(line);
    }
    target.sort((a, b) => a.id - b.id);
  }
  return merged;
};

const search = (q: RecallQuery): VoiceLine[][] => {
  let hits = findHits(q);

  // "what did Osha say about the raid": Osha may answer without the word.
  // Find the topic from anyone, keep the excerpts where Osha speaks.
  let speakerInExcerpt: string[] | null = null;
  if (hits.length === 0 && q.topic && q.speakerIds?.length) {
    hits = findHits({ ...q, speakerIds: undefined });
    speakerInExcerpt = q.speakerIds;
  }

  if (!q.topic) {
    // Latest lines: one chronological stretch, not separate excerpts
    return hits.length > 0 ? [hits.reverse()] : [];
  }

  let excerpts = mergeExcerpts(hits.map((hit) => withContext(q.guildId, hit)));
  if (speakerInExcerpt) {
    const wanted = speakerInExcerpt;
    excerpts = excerpts.filter((e) =>
      e.some((l) => l.speakerId && wanted.includes(l.speakerId)),
    );
  }

  // Best excerpts (by their best hit), then told in order
  const picked: VoiceLine[][] = [];
  let lines = 0;
  for (const excerpt of excerpts.slice(0, MAX_EXCERPTS)) {
    if (lines + excerpt.length > MAX_LINES) break;
    picked.push(excerpt);
    lines += excerpt.length;
  }
  return picked.sort((a, b) => a[0].at - b[0].at);
};

/**
 * Search with all filters; if nothing turns up, drop "when", then "who"
 * (never the topic - without it the answer would be about something else).
 */
export const recallConversation = (q: RecallQuery): RecallResult => {
  const attempts: [RecallQuery, RecallResult["relaxed"]][] = [[q, []]];
  if (q.when) attempts.push([{ ...q, when: undefined }, ["when"]]);
  if (q.speakerIds?.length && q.topic) {
    attempts.push([
      { ...q, speakerIds: undefined },
      q.when ? ["when", "who"] : ["who"],
    ]);
  }
  for (const [query, relaxed] of attempts) {
    const excerpts = search(query);
    if (excerpts.length > 0) return { excerpts, relaxed };
  }
  return { excerpts: [], relaxed: [] };
};

// ===== FORMAT =====

const pad = (n: number) => String(n).padStart(2, "0");
const clock = (t: number) => {
  const d = new Date(t);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/** "today", "yesterday", "Monday", "Mon 3 Nov" */
export const dayLabel = (t: number, now = Date.now()): string => {
  const days = Math.round((startOfDay(now) - startOfDay(t)) / DAY);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  const d = new Date(t);
  const weekday = WEEKDAYS[d.getDay()];
  const name = weekday[0].toUpperCase() + weekday.slice(1);
  if (days < 7) return name;
  return `${name.slice(0, 3)} ${d.getDate()} ${d.toLocaleString("en", { month: "short" })}`;
};

/** Excerpts as text for the AI: a header per excerpt, a line per utterance */
export const formatExcerpts = (
  excerpts: VoiceLine[][],
  now = Date.now(),
): string =>
  excerpts
    .map((excerpt) => {
      const header = `[${dayLabel(excerpt[0].at, now)}, ${clock(excerpt[0].at)}]`;
      const lines = excerpt.map(
        (l) =>
          `  ${clock(l.at)} ${l.speakerId === "zenbot" ? "Zenbot (you)" : l.speaker}: ${l.text}`,
      );
      return [header, ...lines].join("\n");
    })
    .join("\n");

/** How far back recall can see */
export const recallHorizon = (): string =>
  voiceLogDays() === 0
    ? "Voice lines aren't being kept (VOICE_LOG_DAYS=0)"
    : `Voice lines are kept ${voiceLogDays()} days`;
