export interface LayoutCameraPilot {
  fovDeg: number
  position: readonly [number, number, number]
  lookAt: readonly [number, number, number]
  near: number
  far: number
  oceanSurfaceY: number
  sceneTransform: {
    translate: readonly [number, number, number]
    scale: number
  }
}

export interface ScreenProjectionPoint {
  x: number
  y: number
  ndcX: number
  ndcY: number
  depth: number
  inFrustum: boolean
}

export declare const LAYOUT_CAMERA_PILOT: Readonly<LayoutCameraPilot>
export declare function projectWorldToScreen(
  point: readonly [number, number, number],
  width: number,
  height: number,
  cam?: LayoutCameraPilot,
): ScreenProjectionPoint
