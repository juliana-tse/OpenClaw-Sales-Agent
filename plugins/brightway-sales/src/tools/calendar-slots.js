import { canUseSalesTools } from "../access.js";
import { computeFreeSlots } from "../calendar.js";
import { toolResult } from "./tool-io.js";

export function calendarSlotsTool(cfg) {
  return {
    name: "brightway_calendar_slots",
    label: "Brightway Calendar Slots",
    description:
      "Consult agent-test@kazootechnology.com Google Calendar and return 2-3 free 30-minute meeting slots within business hours (Mon-Fri 09:00-18:00 Asia/Hong_Kong), avoiding busy events.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        days: {
          type: "integer",
          minimum: 1,
          maximum: 21,
          description: "Lookahead window in days (default 10).",
        },
        count: {
          type: "integer",
          minimum: 2,
          maximum: 3,
          description: "Number of 30-minute slots to propose (2 or 3, default 3).",
        },
        prefer_days: {
          type: "string",
          description: "Optional comma-separated preferred weekdays, e.g. 'tue,thu'.",
        },
        prefer_window: {
          type: "string",
          enum: ["morning", "afternoon", "any"],
          description: "Optional preferred time window (default 'any').",
        },
        earliest_time: {
          type: "string",
          description: "Optional earliest HKT start time in 24h HH:MM format within 09:00-18:00 (e.g. '09:30').",
        },
        latest_time: {
          type: "string",
          description: "Optional latest HKT end time in 24h HH:MM format within 09:00-18:00 (e.g. '10:20' for 'before 10:20').",
        },
      },
    },
    isVisible: (toolContext) => canUseSalesTools(toolContext, cfg),
    async execute(params, toolContext) {
      if (!canUseSalesTools(toolContext, cfg)) {
        return toolResult({ ok: false, error: "ACCESS_DENIED" });
      }
      const slots = await computeFreeSlots(cfg, {
        days: params.days || 10,
        count: params.count || 3,
        preferDays: params.prefer_days || "",
        preferWindow: params.prefer_window || "any",
        earliestTime: params.earliest_time || "",
        latestTime: params.latest_time || "",
      });
      return toolResult({ ok: true, ...slots });
    },
  };
}
