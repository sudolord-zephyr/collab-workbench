/** A single isolated WebGL Fluid Simulation instance. */
export interface Fluid {
  draw(seconds: number): void;
  move(pointerId: number, x: number, y: number): void;
  end(pointerId?: number): void;
  resize(): void;
  splashes(count?: number): void;
  audio(spectrum: ArrayLike<number>): boolean;
  destroy(): void;
}

export function createFluid(canvas: HTMLCanvasElement, textureUrl: string, maxQuality?: number): Fluid;
