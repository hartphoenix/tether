/**
 * The Paseo plugin's one connection to the service (ONECONN): a server-sent event stream carrying what the plugin
 * used to long-poll for. `turns` is the Go snapshot for its host, `host` what it carries out (intents, the Folio
 * version and which agents have documents), and `chat` each chat that changed. Each kind is sent on connect and then
 * only when it differs from what this stream last sent. A comment every 15 s keeps an idle stream from being cut.
 */
export type PaseoEventSource = { event: "turns" | "host"; subscribe(send: () => void): () => void; value(): unknown };

export function paseoEventStream(options: {
  signal: AbortSignal;
  sources: PaseoEventSource[];
  chat: (send: (change: unknown) => void) => () => void;
  /** Runs before each send, as the lease the stream holds may have changed. */
  changed?: () => void;
  closed?: () => void;
}): Response {
  let close = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const encoder = new TextEncoder(), last = new Map<string, string>();
      const write = (event: string, data: string) => { if (!closed) controller.enqueue(encoder.encode(`event: ${event}\ndata: ${data}\n\n`)); };
      const offs = options.sources.map(source => {
        const send = () => {
          options.changed?.();
          const data = JSON.stringify(source.value());
          if (last.get(source.event) === data) return;
          last.set(source.event, data);
          write(source.event, data);
        };
        return { off: source.subscribe(send), send };
      });
      const offChat = options.chat(change => write("chat", JSON.stringify(change)));
      const timer = setInterval(() => { if (!closed) controller.enqueue(encoder.encode(": heartbeat\n\n")); }, 15_000);
      close = () => {
        if (closed) return;
        closed = true;
        clearInterval(timer);
        for (const { off } of offs) off();
        offChat();
        options.signal.removeEventListener("abort", close);
        options.closed?.();
        try { controller.close(); } catch {}
      };
      options.signal.addEventListener("abort", close, { once: true });
      if (options.signal.aborted) close();
      else for (const { send } of offs) send();
    },
    cancel() { close(); },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" } });
}
