interface WebExtEvent<F> { addListener(fn: F): void }

interface WebExtTab { id?: number; url?: string }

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
  action: { onClicked: WebExtEvent<(tab: WebExtTab) => void> };
  scripting: { executeScript(o: { target: { tabId: number }; files: string[] }): Promise<unknown> };
  runtime: {
    onStartup: WebExtEvent<() => void>;
    onMessage: WebExtEvent<(msg: ExtMessage, sender: unknown, reply: (r: unknown) => void) => boolean | void>;
    sendMessage(msg: ExtMessage): Promise<unknown>;
  };
}

interface ExtMessage { type: string; [k: string]: unknown }

declare const chrome: WebExt;
declare const browser: WebExt | undefined;
