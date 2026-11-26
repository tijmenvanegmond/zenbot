import { describe, it, expect, beforeEach } from "vitest";
import { getDb, resetDb } from "../../src/services/db";
import {
  dayLabel,
  formatExcerpts,
  parseWhen,
  recallConversation,
} from "../../src/services/voice/conversationRecall";

// Thursday 26 November 2026, 15:00 local time
const NOW = new Date(2026, 10, 26, 15, 0).getTime();
const at = (day: number, hour: number, minute = 0) =>
  new Date(2026, 10, day, hour, minute).getTime();

const say = (speaker: string, speakerId: string, text: string, time: number) =>
  getDb()
    .prepare(
      "INSERT INTO voice_lines (guild_id, speaker, speaker_id, text, at) VALUES ('g1', ?, ?, ?, ?)",
    )
    .run(speaker, speakerId, text, time);

describe("parseWhen", () => {
  const range = (text: string) => {
    const r = parseWhen(text, NOW);
    return r && [new Date(r.from), new Date(r.to)];
  };

  it("understands days relative to now, in local time", () => {
    expect(range("yesterday")).toEqual([
      new Date(2026, 10, 25),
      new Date(2026, 10, 26),
    ]);
    expect(range("what did we say today")?.[0]).toEqual(new Date(2026, 10, 26));
    expect(range("3 days ago")).toEqual([
      new Date(2026, 10, 23),
      new Date(2026, 10, 24),
    ]);
  });

  it("finds the most recent weekday", () => {
    // Thursday today: "tuesday" is two days back, "last thursday" a week
    expect(range("on tuesday")?.[0]).toEqual(new Date(2026, 10, 24));
    expect(range("last thursday")?.[0]).toEqual(new Date(2026, 10, 19));
    expect(range("thursday")?.[0]).toEqual(new Date(2026, 10, 26));
  });

  it("knows weeks, spans and night", () => {
    // Calendar weeks start on Monday
    expect(range("last week")).toEqual([
      new Date(2026, 10, 16),
      new Date(2026, 10, 23),
    ]);
    expect(range("this week")?.[0]).toEqual(new Date(2026, 10, 23));
    expect(range("past 2 hours")?.[0]).toEqual(new Date(2026, 10, 26, 13));
    expect(range("last night")).toEqual([
      new Date(2026, 10, 25, 18),
      new Date(2026, 10, 26, 6),
    ]);
  });

  it("returns null without a time", () => {
    expect(parseWhen("about the raid", NOW)).toBeNull();
  });
});

describe("recallConversation", () => {
  beforeEach(() => {
    resetDb();
    // Monday night
    say("Nem", "u1", "who's up for the raid on friday", at(23, 21, 0));
    say("Osha", "u2", "count me in", at(23, 21, 1));
    say("Murloc", "u3", "I'll bring snacks", at(23, 21, 2));
    say("Nem", "u1", "great, nine o'clock then", at(23, 21, 3));
    // Wednesday, unrelated
    say("Osha", "u2", "my cat knocked over the plant again", at(25, 20, 0));
    say(
      "Zenbot",
      "zenbot",
      "Your cat has more ambition than you.",
      at(25, 20, 1),
    );
  });

  it("returns a hit with the lines around it", () => {
    const { excerpts, relaxed } = recallConversation({
      guildId: "g1",
      topic: "raids",
    });
    expect(relaxed).toEqual([]);
    expect(excerpts).toHaveLength(1);
    expect(excerpts[0].map((l) => l.text)).toEqual([
      "who's up for the raid on friday",
      "count me in",
      "I'll bring snacks",
      "great, nine o'clock then",
    ]);
  });

  it("finds what someone said about a topic, even without the word", () => {
    // Osha never said "raid" - but answered right after it came up
    const { excerpts } = recallConversation({
      guildId: "g1",
      topic: "raid",
      speakerIds: ["u2"],
    });
    expect(excerpts[0].map((l) => l.text)).toContain("count me in");
  });

  it("drops the time filter rather than finding nothing, and says so", () => {
    const { excerpts, relaxed } = recallConversation({
      guildId: "g1",
      topic: "raid",
      when: parseWhen("yesterday", NOW)!,
    });
    expect(relaxed).toEqual(["when"]);
    expect(excerpts).toHaveLength(1);
  });

  it("without a topic, returns what someone said in that time", () => {
    const { excerpts } = recallConversation({
      guildId: "g1",
      speakerIds: ["zenbot"],
      when: parseWhen("yesterday", NOW)!,
    });
    expect(excerpts[0].map((l) => l.text)).toEqual([
      "Your cat has more ambition than you.",
    ]);
  });

  it("finds nothing rather than something unrelated", () => {
    expect(
      recallConversation({ guildId: "g1", topic: "pizza" }).excerpts,
    ).toEqual([]);
    expect(
      recallConversation({ guildId: "other", topic: "raid" }).excerpts,
    ).toEqual([]);
  });

  it("formats excerpts with day, time and speaker", () => {
    const { excerpts } = recallConversation({ guildId: "g1", topic: "cat" });
    const text = formatExcerpts(excerpts, NOW);
    expect(text).toContain("[yesterday, 20:00]");
    expect(text).toContain("20:01 Zenbot (you): Your cat has more ambition");
    expect(dayLabel(at(23, 21), NOW)).toBe("Monday");
    expect(dayLabel(at(10, 21), NOW)).toBe("Tue 10 Nov");
  });
});
