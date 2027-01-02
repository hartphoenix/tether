/// <reference lib="dom" />
/** Unsupported Paseo 0.23.0+ boundary. No hook index or component-name assumptions. */
export type NativeClient = {
  sendAgentMessage(agent: string, text: string, options: { messageId: string; [key: string]: unknown }): Promise<unknown>;
  deleteAgent?(agent: string): Promise<void>;
  fetchAgentTimeline(agent: string, options: Record<string, unknown>): Promise<{ entries: { item: { type: string; clientMessageId?: string; messageId?: string } }[]; hasOlder: boolean; startCursor: unknown }>;
};
export type Composer = {
  voiceServerId: string; voiceAgentId: string; client: NativeClient;
  attachments: unknown[]; onSubmit: (payload: unknown) => void;
  onQueue?: (payload: unknown) => void;
  defaultSendBehavior: string; sendShortcut?: string; isAgentRunning: boolean;
  disabled?: boolean; readOnly?: boolean; isSubmitDisabled?: boolean; isSubmitLoading?: boolean;
};
type Fiber = { memoizedProps?: Partial<Composer> & { ref?: unknown }; ref?: unknown; return?: Fiber };

export function isNativeSendButton(element: HTMLElement): boolean {
  const key = Object.keys(element).find(key => key.startsWith("__reactFiber$"));
  let fiber: { memoizedProps?: Record<string, unknown>; return?: unknown } | undefined = key ? Reflect.get(element, key) : undefined;
  for (let depth = 0; fiber && depth < 30; depth++, fiber = fiber.return as typeof fiber) {
    const props = fiber.memoizedProps;
    if (typeof props?.onDefaultSendAction === "function" && typeof props.submitAccessibilityLabel === "string" && props.shouldShow === true) return true;
  }
  return false;
}

function isComposerProps(p: Fiber["memoizedProps"]): p is Composer {
  return typeof p?.voiceServerId === "string" && typeof p.voiceAgentId === "string" && /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(p.voiceAgentId) && typeof p.onSubmit === "function" && Array.isArray(p.attachments) && typeof p.client?.sendAgentMessage === "function" && typeof p.client.fetchAgentTimeline === "function";
}

function reactFiber(element: HTMLElement): Fiber | undefined {
  for (let node: HTMLElement | null = element, steps = 0; node && steps < 8; node = node.parentElement, steps++) {
    const key = Object.keys(node).find(k => k.startsWith("__reactFiber$"));
    if (key) return Reflect.get(node, key) as Fiber | undefined;
  }
  return undefined;
}

export function composer(input: HTMLElement): Composer | null {
  let fiber = reactFiber(input);
  for (let depth = 0; fiber && depth < 120; depth++, fiber = fiber.return) {
    const p = fiber.memoizedProps;
    if (isComposerProps(p)) return p;
  }
  return null;
}

export type PromptHandle = { getText(): string; replaceText(text: string): void };

/** Live PromptEditor/MessageInput ref handle, preferring MessageInput's ref so onChangeText stays in sync. */
export function livePromptHandle(input: HTMLElement): PromptHandle | null {
  let fiber = reactFiber(input);
  let fallback: PromptHandle | null = null;
  for (let depth = 0; fiber && depth < 120; depth++, fiber = fiber.return) {
    const ref = fiber.memoizedProps?.ref ?? fiber.ref;
    const current = ref && typeof ref === "object" && "current" in ref ? (ref as { current?: unknown }).current : undefined;
    const isHandle = current && typeof current === "object"
      && typeof (current as { getText?: unknown }).getText === "function"
      && typeof (current as { replaceText?: unknown }).replaceText === "function";
    const isMessageInput = isComposerProps(fiber.memoizedProps);
    if (isHandle) {
      const target = current as { getText: () => unknown; replaceText: (text: string) => void };
      const handle: PromptHandle = {
        getText: () => { const text = target.getText(); return typeof text === "string" ? text : ""; },
        replaceText: text => target.replaceText(text),
      };
      if (isMessageInput) return handle;
      fallback ??= handle;
    }
    if (isMessageInput) break;
  }
  return fallback;
}

export function isReadOnlyInput(input: HTMLElement): boolean {
  return input.getAttribute("aria-readonly") === "true"
    || input.getAttribute("aria-disabled") === "true"
    || input.getAttribute("contenteditable") === "false"
    || input.contentEditable === "false";
}

export function shouldSubmitOnEnter(event: Pick<KeyboardEvent, "key" | "shiftKey" | "altKey" | "metaKey" | "ctrlKey" | "isComposing">, c: Pick<Composer, "sendShortcut">): boolean {
  if (event.key !== "Enter" || event.shiftKey || event.altKey || event.isComposing) return false;
  if (c.sendShortcut === "mod-enter") return event.metaKey || event.ctrlKey;
  return true;
}

export const inputSelector = "[data-prompt-editor]";
export function inputs(): HTMLElement[] { return Array.from(document.querySelectorAll<HTMLElement>(inputSelector)); }
export function scope(c: Composer): string { return JSON.stringify([c.voiceServerId, c.voiceAgentId]); }
