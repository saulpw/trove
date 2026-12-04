interface WebExtEvent<F> { addListener(fn: F): void }

interface WebExt {
  identity: {
    getRedirectURL(path?: string): string;
    launchWebAuthFlow(o: { url: string; interactive: boolean }): Promise<string>;
  };
  storage: { local: { get(key: string): Promise<Record<string, unknown>>; set(items: Record<string, unknown>): Promise<void> } };
  alarms: {
    create(name: string, o: { periodInMinutes: number; delayInMinutes?: number }): Promise<void> | void;
    onAlarm: WebExtEvent<(a: { name: string }) => void>;
  };
  runtime: {
    onStartup: WebExtEvent<() => void>;
    onInstalled: WebExtEvent<() => void>;
    onMessage: WebExtEvent<(msg: { type: string }, sender: unknown, reply: (r: unknown) => void) => boolean | void>;
    sendMessage(msg: { type: string }): Promise<unknown>;
  };
}

declare const chrome: WebExt;
declare const browser: WebExt | undefined;
