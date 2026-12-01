/**
 * As much of the extension API as this package uses, so that it needs no type package.
 * Manifest V3, Chromium.
 */
declare namespace chrome {
  interface Event<F extends (...args: any[]) => unknown> {
    addListener(fn: F): void;
  }
  namespace runtime {
    const id: string | undefined;
    const lastError: { message?: string } | undefined;
    interface MessageSender {
      tab?: { id?: number };
      frameId?: number;
      origin?: string;
      url?: string;
      id?: string;
    }
    interface Port {
      name: string;
      sender?: MessageSender;
      postMessage(message: unknown): void;
      disconnect(): void;
      onMessage: Event<(message: unknown) => void>;
      onDisconnect: Event<() => void>;
    }
    function connect(info: { name: string }): Port;
    function getURL(path: string): string;
    function sendMessage(message: unknown): Promise<any>;
    const onConnect: Event<(port: Port) => void>;
    const onMessage: Event<(message: any, sender: MessageSender, sendResponse: (response: unknown) => void) => boolean | void>;
  }
  namespace storage {
    interface Area {
      get(keys: string | string[]): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
    }
    const local: Area;
    const session: Area;
  }
  namespace tabs {
    interface Tab {
      id?: number;
      url?: string;
      title?: string;
    }
    function get(tabId: number): Promise<Tab>;
    function query(info: { active?: boolean; currentWindow?: boolean }): Promise<Tab[]>;
    const onUpdated: Event<(tabId: number, changeInfo: { status?: string }) => void>;
    const onRemoved: Event<(tabId: number) => void>;
  }
  namespace scripting {
    function executeScript(injection: { target: { tabId: number; frameIds?: number[] }; files: string[]; world?: 'ISOLATED' | 'MAIN'; injectImmediately?: boolean }): Promise<unknown>;
  }
  namespace action {
    function setBadgeText(details: { tabId?: number; text: string }): Promise<void>;
    function setBadgeBackgroundColor(details: { tabId?: number; color: string }): Promise<void>;
    function setTitle(details: { tabId?: number; title: string }): Promise<void>;
  }
}
