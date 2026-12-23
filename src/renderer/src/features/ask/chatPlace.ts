/**
 * Where the student was reading in a chat, kept for each entry of the window's history, so Back from another page returns
 * there and not to the latest message. The place is a message and how far its top was from the window's: the messages
 * above can take another height once the chat is drawn again.
 */
export type ChatPlace = {
  chat: string;
  /** The first message that was drawn, so the one to return to is among those drawn again. */
  from: number;
  message: string;
  top: number;
};

const places = new Map<string, ChatPlace>();

/** Keeps the place for `entry`, or forgets it when the student was at the chat's end, where a chat opens anyway. */
export function keepChatPlace(entry: string, place: ChatPlace | null): void {
  if (place) places.set(entry, place);
  else places.delete(entry);
}

/** The place kept for `entry`, if it is in `chat`. */
export function chatPlace(entry: string, chat: string | undefined): ChatPlace | null {
  const place = places.get(entry);
  return place && place.chat === chat ? place : null;
}

/** The message at the top of the window: the last one that starts at or above it, or the first below when none does. */
export function readingAt(messages: ReadonlyArray<{ id: string; top: number }>): { id: string; top: number } | null {
  let at: { id: string; top: number } | null = null;
  for (const message of messages) {
    if (at && message.top > 0) break;
    at = message;
  }
  return at;
}
