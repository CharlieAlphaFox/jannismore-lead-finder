import "server-only";
import { getActorById } from "./registry-server";

/**
 * Coerces string values in actor input that represent JSON arrays or objects
 * into actual arrays/objects before sending to Apify (e.g. input.cookies).
 */
export function coerceActorInput(
  input: Record<string, unknown>,
  actorId: string
): Record<string, unknown> {
  const actor = getActorById(actorId);
  const descriptions = actor?.inputFieldDescriptions;
  const result: Record<string, unknown> = {};

  // Fields that must stay as newline-joined strings (not arrays) for specific actors
  const stringJoinFields: Record<string, string[]> = {
    "apify/google-search-scraper": ["queries"],
  };
  const joinAsString = stringJoinFields[actorId] ?? [];

  for (const [key, value] of Object.entries(input)) {
    // If this field must be a plain string for this actor, join arrays with newlines
    if (joinAsString.includes(key)) {
      if (Array.isArray(value)) {
        result[key] = value.join("\n");
      } else {
        result[key] = value;
      }
      continue;
    }

    if (typeof value !== "string") {
      result[key] = value;
      continue;
    }

    const fieldType = descriptions?.[key]?.type;
    let parsed: unknown = undefined;

    if (fieldType === "string-array") {
      try {
        parsed = JSON.parse(value);
        if (!Array.isArray(parsed)) parsed = undefined;
      } catch {
        // leave as string
      }
    }

    if (parsed === undefined) {
      const trimmed = value.trim();
      if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
        try {
          parsed = JSON.parse(value);
          const use =
            Array.isArray(parsed) ||
            (typeof parsed === "object" &&
              parsed !== null &&
              Object.prototype.toString.call(parsed) === "[object Object]");
          if (!use) parsed = undefined;
        } catch {
          parsed = undefined;
        }
      }
    }

    // countryCode: lowercase, and skip entirely if empty (continent-level searches)
    if (key === "countryCode" && typeof value === "string") {
      const lower = value.toLowerCase().trim();
      if (lower !== "") result[key] = lower;
      continue;
    }

    result[key] = parsed !== undefined ? parsed : value;
  }

  return result;
}
