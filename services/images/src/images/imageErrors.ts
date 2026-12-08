// Why an uploaded image is refused, and the size limits that apply to every format (NIT-341).

/** Why an image was rejected; becomes the error code of the 400 answer. */
export type ImageProblem = 'IMAGE_TYPE_UNSUPPORTED' | 'IMAGE_INVALID' | 'IMAGE_DIMENSIONS_TOO_LARGE'

export class ImageRejectedError extends Error {
  readonly problem: ImageProblem

  constructor(problem: ImageProblem, detail: string) {
    super(`${problem}: ${detail}`)
    this.name = 'ImageRejectedError'
    this.problem = problem
  }
}

/** Largest image accepted, in pixels (50 megapixels). */
export const MAX_PIXELS = 50_000_000
export const MAX_SIDE = 30_000

export const invalid = (detail: string): ImageRejectedError => new ImageRejectedError('IMAGE_INVALID', detail)

export function checkDimensions(width: number, height: number): void {
  if (width < 1 || height < 1) throw invalid('zero size')
  if (width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS) {
    throw new ImageRejectedError('IMAGE_DIMENSIONS_TOO_LARGE', `${width}x${height}`)
  }
}
