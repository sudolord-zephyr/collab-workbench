/// <reference types="vite/client" />

declare module 'y-monaco' {
  export class MonacoBinding {
    constructor(ytext: any, model: any, editors?: Set<any>, awareness?: any, options?: any);
    destroy(): void;
  }
}

declare module 'y-protocols/awareness' {
  export class Awareness {
    constructor(doc: any);
    clientID: number;
    setLocalState(state: any | null): void;
    setLocalStateField(field: string, value: any): void;
    getLocalState(): any;
    getStates(): Map<number, any>;
    on(event: 'update' | 'change', fn: (update: { added: number[]; updated: number[]; removed: number[] }, origin: any) => void): void;
    off(event: 'update' | 'change', fn: (...args: any[]) => void): void;
    removeStates(states: number[], origin?: any): void;
    destroy(): void;
  }
  export function encodeAwarenessUpdate(awareness: Awareness, clients: number[], states?: Map<number, any>): Uint8Array;
  export function applyAwarenessUpdate(awareness: Awareness, update: Uint8Array, origin: any): void;
  export function removeAwarenessStates(awareness: Awareness, clients: number[], origin: any): void;
}

interface Window {
  MonacoEnvironment?: any;
}
