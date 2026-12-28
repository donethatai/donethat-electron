// Jimp itself loads its decoder with import(), which jest cannot run.
const mockImage = { bitmap: { width: 200, height: 100 }, composite: jest.fn(), getBuffer: jest.fn(async () => Buffer.from('masked')) }
const mockJimp = Object.assign(jest.fn((options) => options), { read: jest.fn() })
jest.mock('jimp', () => ({ Jimp: mockJimp }))
jest.mock('electron-log', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }))
jest.mock('electron', () => ({ screen: {} }))
jest.mock('../captureWindows', () => ({}))

const { applyMaskToImage } = require('../windowRegionUtils')

const IMAGE = 'data:image/png;base64,cmF3'
const region = { x: 10, y: 0, width: 50, height: 50 }
const bounds = { width: 100, height: 50 }

beforeEach(() => {
  jest.clearAllMocks()
  mockJimp.read.mockResolvedValue(mockImage)
})

test('covers the region at the size of the image', async () => {
  await expect(applyMaskToImage(IMAGE, [region], bounds)).resolves.toBe(`data:image/jpeg;base64,${Buffer.from('masked').toString('base64')}`)
  expect(mockImage.composite).toHaveBeenCalledWith(expect.objectContaining({ width: 100, height: 100 }), 20, 0, { mode: 'srcOver' })
})

test('leaves the image alone when there is nothing to cover', async () => {
  await expect(applyMaskToImage(IMAGE, [], bounds)).resolves.toBe(IMAGE)
})

test.each([
  ['the image cannot be read', () => mockJimp.read.mockRejectedValue(new Error('unknown format')), bounds, 'unknown format'],
  ['the mask cannot be drawn', () => mockImage.composite.mockImplementationOnce(() => { throw new Error('no memory') }), bounds, 'no memory'],
  ['the screen size is unknown', () => {}, { width: 0, height: 0 }, 'No screen bounds']
])('throws instead of returning the image when %s', async (_label, arrange, screenBounds, message) => {
  arrange()
  await expect(applyMaskToImage(IMAGE, [region], screenBounds)).rejects.toThrow(message)
})
