// noVNC ships no types; these are the members web/desktop.ts uses (node_modules/@novnc/novnc/core/rfb.js).
export declare class RFB extends EventTarget {
  constructor(target: HTMLElement, socket: WebSocket, options?: { shared?: boolean });
  viewOnly: boolean;
  scaleViewport: boolean;
  background: string;
  qualityLevel: number;
  compressionLevel: number;
  disconnect(): void;
  focus(): void;
  sendCtrlAltDel(): void;
  clipboardPasteFrom(text: string): void;
  toBlob(callback: (blob: Blob | null) => void, type?: string): void;
}
