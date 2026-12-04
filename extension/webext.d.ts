interface WebExtEvent<F> { addListener(fn: F): void }

interface WebExtTab { id?: number; url?: string; title?: string }

interface WebExtPort {
  name: string;
  postMessage(m: unknown): void;
  disconnect(): void;
  onMessage: WebExtEvent<(m: unknown) => void>;
  onDisconnect: WebExtEvent<() => void>;
}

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
  action: {
    onClicked: WebExtEvent<(tab: WebExtTab) => void>;
    setBadgeText(o: { text: string }): Promise<void>;
    setBadgeBackgroundColor(o: { color: string }): Promise<void>;
    setTitle(o: { title: string }): Promise<void>;
  };
  scripting: { executeScript(o: { target: { tabId: number }; files: string[] }): Promise<unknown> };
  windows: { create(o: { url: string; type: 'popup'; width: number; height: number }): Promise<unknown> };
  runtime: {
    onStartup: WebExtEvent<() => void>;
    onMessage: WebExtEvent<(msg: ExtMessage, sender: unknown, reply: (r: unknown) => void) => boolean | void>;
    onConnect: WebExtEvent<(port: WebExtPort) => void>;
    sendMessage(msg: ExtMessage): Promise<unknown>;
    connect(o: { name: string }): WebExtPort;
    getURL(path: string): string;
  };
}

interface ExtMessage { type: string; [k: string]: unknown }

declare const chrome: WebExt;
declare const browser: WebExt | undefined;
