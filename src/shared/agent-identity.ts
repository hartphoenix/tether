/**
 * Agent identity contract shared by the daemon and the reader. An agent signs
 * its work with an immutable ID; its display name, icon and color come from the
 * daemon's identity registry.
 */
export type IdentityKind = "agent" | "human";
/** `unnamed`: the agent hasn't named itself, and `name` is its `agent-xxxx` placeholder. */
export type Identity = { id: string; name: string; icon: string | null; colorSlot: number | null; kind: IdentityKind; unnamed?: true };

/** The human reader's identity: never registered, never colored. */
export const HUMAN_ID = "human";
/** Number of theme-able agent colors, `--tether-agent-1` through `--tether-agent-12`. */
export const AGENT_COLOR_COUNT = 12;
/** An agent is active, holding its name and icon, this long after it was last seen. */
export const ACTIVE_AGENT_MS = 24 * 60 * 60_000;
export const MAX_AGENT_NAME_LENGTH = 80;
export const MAX_AGENT_ID_LENGTH = 200;

/** Go icon names, in the order of `turnIcons` in src/web/turn-icons.ts. */
export const AGENT_ICON_NAMES = [
  "balloon", "blender", "cake-slice", "chef-hat", "chess-rook", "flame", "line-squiggle", "mirror-round",
  "notebook-pen", "paper-bag", "pickaxe", "ticket-check", "volleyball", "bowling", "catapult", "curling-stone",
  "dominoes-3", "glyph-curl", "glyph-infinity", "glyph-meander", "glyph-s", "newtons-cradle-left", "newtons-cradle",
  "pulse-ball", "spinning-top-tilt", "tetherball-whoosh", "wave-nodes", "winged-heel",
] as const;

export const isHumanId = (id: string) => id.trim().toLocaleLowerCase() === HUMAN_ID;
export const nameKey = (name: string) => name.trim().normalize("NFC").toLocaleLowerCase();

/** An agent's name until it names itself: `agent-` and four characters, unique among identities. */
export const PLACEHOLDER_NAME = /^agent-[a-z0-9]{4}$/i;
/** Said to an agent that hasn't named itself, on each result until it does. */
export const nameYourself = (placeholder: string) => `Tether shows you as "${placeholder}" until you name yourself. On your next Tether call, pass one or two words tied to your task as --actor. That stays your name.`;
