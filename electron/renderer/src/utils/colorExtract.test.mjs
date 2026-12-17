import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { extractDominantColor } from './colorExtract.ts'

function installCanvasDocument(rgba) {
  const prevDocument = globalThis.document
  globalThis.document = {
    createElement: () => ({
      width: 0,
      height: 0,
      getContext: () => ({
        clearRect: () => {},
        drawImage: () => {},
        getImageData: () => ({ data: new Uint8ClampedArray(rgba) }),
      }),
    }),
  }
  return () => {
    if (prevDocument === undefined) delete globalThis.document
    else globalThis.document = prevDocument
  }
}

test('extractDominantColor uses createImageBitmap with 32x32 resize options and closes the bitmap', async () => {
  const restoreDoc = installCanvasDocument([220, 40, 60, 255])
  const prevFetch = globalThis.fetch
  const prevCreateImageBitmap = globalThis.createImageBitmap
  let capturedOptions = null
  let closed = false

  globalThis.fetch = async () => ({
    ok: true,
    blob: async () => ({ size: 4 }),
  })
  globalThis.createImageBitmap = async (_blob, options) => {
    capturedOptions = options
    return { close: () => { closed = true } }
  }

  try {
    const color = await extractDominantColor('crate://artwork/bitmap-test.jpg')
    assert.equal(color, '#dc283c')
    assert.deepEqual(capturedOptions, { resizeWidth: 32, resizeHeight: 32 })
    assert.equal(closed, true, 'ImageBitmap must be closed after pixel readback')
  } finally {
    globalThis.fetch = prevFetch
    if (prevCreateImageBitmap === undefined) delete globalThis.createImageBitmap
    else globalThis.createImageBitmap = prevCreateImageBitmap
    restoreDoc()
  }
})

test('extractDominantColor falls back to Image when createImageBitmap fails', async () => {
  const restoreDoc = installCanvasDocument([40, 180, 90, 255])
  const prevFetch = globalThis.fetch
  const prevCreateImageBitmap = globalThis.createImageBitmap
  const prevImage = globalThis.Image
  let imageUsed = false

  globalThis.fetch = async () => { throw new Error('fetch unsupported') }
  globalThis.createImageBitmap = async () => { throw new Error('bitmap unsupported') }
  globalThis.Image = class FakeImage {
    set src(_value) {
      imageUsed = true
      queueMicrotask(() => this.onload?.())
    }
  }

  try {
    const color = await extractDominantColor('crate://artwork/image-fallback-test.jpg')
    assert.equal(imageUsed, true)
    assert.equal(color, '#28b45a')
  } finally {
    globalThis.fetch = prevFetch
    if (prevCreateImageBitmap === undefined) delete globalThis.createImageBitmap
    else globalThis.createImageBitmap = prevCreateImageBitmap
    if (prevImage === undefined) delete globalThis.Image
    else globalThis.Image = prevImage
    restoreDoc()
  }
})
