import {
  ZenAction,
  ActionContext,
  ActionParameters,
  ActionResult,
} from "../actionTypes";
import { findMemberByName, preferredName } from "../../services/people";
import {
  formatExcerpts,
  parseWhen,
  recallConversation,
  recallHorizon,
} from "../../services/voice/conversationRecall";
import { logger } from "../../utils/logger";

/**
 * "Zenbot, what did Osha say about the raid last week?" - searches what was
 * said in voice (see conversationRecall.ts). The AI gets real excerpts with
 * times and speakers, so it answers from what was said instead of guessing.
 */
export class RecallAction implements ZenAction {
  name = "recall";
  description = "Search what was said in voice chat";
  category = "information" as const;

  permissions = {
    allowedSources: ["ai"],
  };

  schema = {
    name: "recall",
    description:
      'Look up what was actually said in voice chat in the past: "what did Osha say about the raid?", "what did we decide yesterday?", "when did Nem mention pizza?", "what did you say earlier?". Returns excerpts with times and speakers. Not needed for the last few minutes - those are already in your context.',
    parameters: {
      type: "object" as const,
      properties: {
        about: {
          type: "string" as const,
          description:
            'Topic words to search for, e.g. "raid", "pizza order". Use the words people would have said. Leave out for "what did X say" without a topic',
        },
        who: {
          type: "string" as const,
          description:
            'Who said it: a name, "me" for the person asking, or "you" for yourself. Leave out for anyone',
        },
        when: {
          type: "string" as const,
          description:
            'When, as they put it: "yesterday", "last tuesday", "this morning", "3 days ago", "last week". Leave out for any time',
        },
      },
      required: [] as string[],
    },
  };

  async execute(
    context: ActionContext,
    parameters: ActionParameters,
  ): Promise<ActionResult> {
    const guild = context.interaction?.guild;
    const about = String(parameters.about ?? "").trim() || undefined;
    const who = String(parameters.who ?? "").trim() || undefined;
    const whenText = String(parameters.when ?? "").trim() || undefined;
    if (!guild) {
      return {
        success: false,
        error: "Not in a server",
        shouldRespond: true,
        responseText: "Recall only works in a server.",
      };
    }
    if (!about && !who && !whenText) {
      return {
        success: false,
        error:
          "Give at least one of about, who or when - otherwise there's nothing to search for",
        shouldRespond: true,
        responseText: "Recall what?",
      };
    }

    // Who: a member (any name or alias), the asker, or Zenbot itself
    let speakerIds: string[] | undefined;
    let whoLabel = who;
    if (who) {
      if (/^(you|yourself|zenbot)$/i.test(who)) {
        speakerIds = ["zenbot"];
        whoLabel = "you";
      } else {
        const member = /^(me|myself|i)$/i.test(who)
          ? await guild.members.fetch(context.user.id).catch(() => null)
          : await findMemberByName(
              guild,
              who,
              context.voiceChannel?.members.values(),
            );
        if (!member) {
          return {
            success: false,
            error: `Nobody called "${who}" found - searched nothing`,
            shouldRespond: true,
            responseText: `I don't know who "${who}" is.`,
          };
        }
        speakerIds = [
          member.id === guild.members.me?.id ? "zenbot" : member.id,
        ];
        whoLabel = preferredName(member);
      }
    }

    const when = whenText ? (parseWhen(whenText) ?? undefined) : undefined;
    const result = recallConversation({
      guildId: guild.id,
      topic: about,
      speakerIds,
      when,
    });

    const searched = [
      about && `about "${about}"`,
      whoLabel && `by ${whoLabel}`,
      whenText &&
        (when
          ? whenText
          : `${whenText} (time not understood, searched all time)`),
    ]
      .filter(Boolean)
      .join(", ");
    logger.info(
      `🔎 ${context.user.username} recalls ${searched}: ${result.excerpts.length} excerpt(s)${result.relaxed.length ? `, dropped ${result.relaxed.join("+")}` : ""}`,
    );

    if (result.excerpts.length === 0) {
      return {
        success: false,
        error: `Nothing said in voice ${searched}. ${recallHorizon()}, and only while you're in voice. Say you don't remember it - don't guess.`,
        shouldRespond: true,
        responseText: "I don't remember anyone saying that.",
      };
    }

    const relaxedNote =
      result.relaxed.length > 0
        ? `Nothing matched exactly - found these after ignoring ${result.relaxed
            .map((r) =>
              r === "when"
                ? `the time (${whenText})`
                : `who said it (${whoLabel})`,
            )
            .join(" and ")}. Say so.\n`
        : "";
    return {
      success: true,
      message: "Found voice excerpts",
      data: { excerpts: result.excerpts.length, relaxed: result.relaxed },
      shouldRespond: true,
      responseText: `${relaxedNote}Said in voice (${searched}), automatically transcribed - expect mishearings. Answer from these lines only; quote or paraphrase, and mention when it was:\n${formatExcerpts(result.excerpts)}`,
    };
  }
}
