import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Use fake timers for retry tests
vi.useFakeTimers()

// Mock dependencies
vi.mock('got', () => ({
  default: vi.fn()
}))

vi.mock('firebase-functions', () => ({
  logger: {
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn()
  }
}))

let fetchBook

describe('fetchBook', () => {
  let mockGot
  let mockLogger

  beforeEach(async () => {
    // Set up environment variable before importing fetchBook
    process.env.GOOGLE_BOOKS_API_KEY = 'test-google-books-api-key'
    fetchBook = (await import('./fetch-book.js')).default

    // Clear all mocks
    vi.clearAllMocks()

    // Get mock functions
    const got = await import('got')
    mockGot = got.default
    mockLogger = (await import('firebase-functions')).logger
  })

  afterEach(() => {
    delete process.env.GOOGLE_BOOKS_API_KEY
    vi.restoreAllMocks()
  })

  it('should successfully fetch book data with valid ISBN', async () => {
    const bookInput = {
      isbn: '9780143127550',
      rating: '4'
    }

    const mockGoogleBooksResponse = {
      items: [
        {
          id: 'test-book-id',
          volumeInfo: {
            title: 'Test Book Title',
            subtitle: 'Test Subtitle',
            authors: ['Test Author'],
            description: 'Test description',
            pageCount: 300,
            categories: ['Fiction'],
            imageLinks: {
              smallThumbnail: 'https://example.com/small.jpg',
              thumbnail: 'https://example.com/thumb.jpg'
            },
            infoLink: 'https://example.com/info',
            previewLink: 'https://example.com/preview'
          }
        }
      ]
    }

    mockGot.mockResolvedValue({ body: JSON.stringify(mockGoogleBooksResponse) })

    const result = await fetchBook(bookInput)

    // Verify got was called with correct URL
    expect(mockGot).toHaveBeenCalledWith(
      'https://www.googleapis.com/books/v1/volumes?q=isbn:9780143127550&key=test-google-books-api-key&country=US'
    )

    // Verify result structure
    expect(result).toEqual({
      book: mockGoogleBooksResponse.items[0],
      rating: '4'
    })
  })

  it('returns null immediately when maxRetries is zero (loop does not run)', async () => {
    const result = await fetchBook({ isbn: '9780143127550', rating: '4' }, 0)
    expect(result).toBeNull()
    expect(mockGot).not.toHaveBeenCalled()
  })

  it('should throw error when ISBN is missing', async () => {
    const bookInput = {
      isbn: null,
      rating: '4'
    }

    await expect(fetchBook(bookInput)).rejects.toThrow('ISBN number required to search Google Books. You passed: null')
  })

  it('should throw error when ISBN is undefined', async () => {
    const bookInput = {
      isbn: undefined,
      rating: '4'
    }

    await expect(fetchBook(bookInput)).rejects.toThrow('ISBN number required to search Google Books. You passed: undefined')
  })

  it('should throw error when ISBN is empty string', async () => {
    const bookInput = {
      isbn: '',
      rating: '4'
    }

    await expect(fetchBook(bookInput)).rejects.toThrow('ISBN number required to search Google Books. You passed: ')
  })

  it('should handle empty items array from Google Books API', async () => {
    const bookInput = {
      isbn: '9780143127550',
      rating: '4'
    }

    const mockEmptyResponse = {
      items: []
    }

    mockGot.mockResolvedValue({ body: JSON.stringify(mockEmptyResponse) })

    const result = await fetchBook(bookInput)

    // Should log info (no result for ISBN) but return object with undefined book
    expect(mockLogger.info).toHaveBeenCalledWith('No result from Google Books for ISBN: 9780143127550; title/author fallback may be used.')
    expect(result).toEqual({
      book: undefined,
      rating: '4'
    })
  })

  it('should handle missing items property from Google Books API', async () => {
    const bookInput = {
      isbn: '9780143127550',
      rating: '4'
    }

    const mockResponseWithoutItems = {
      // Missing items property
      totalItems: 0
    }

    mockGot.mockResolvedValue({ body: JSON.stringify(mockResponseWithoutItems) })

    const result = await fetchBook(bookInput)

    // Should log info (no result for ISBN) but return object with undefined book
    expect(mockLogger.info).toHaveBeenCalledWith('No result from Google Books for ISBN: 9780143127550; title/author fallback may be used.')
    expect(result).toEqual({
      book: undefined,
      rating: '4'
    })
  })

  it('should handle network errors from Google Books API', async () => {
    const bookInput = {
      isbn: '9780143127550',
      rating: '4'
    }

    const mockError = new Error('Network error')
    mockGot.mockRejectedValue(mockError)

    const result = await fetchBook(bookInput)

    // Should log error and return null (non-rate-limit errors don't retry)
    expect(mockLogger.error).toHaveBeenCalledWith('Error fetching data Google Books API.', {
      message: 'Network error',
    })
    expect(result).toBeNull()
  })

  it('logs a sanitized payload without the API key when the Google Books request fails', async () => {
    const bookInput = {
      isbn: '9780143127550',
      rating: '4'
    }

    const secretKey = 'test-google-books-api-key'
    const url = `https://www.googleapis.com/books/v1/volumes?q=isbn:9780143127550&key=${secretKey}&country=US`
    const httpError = Object.assign(
      new Error(`Response code 400 (Bad Request): GET ${url}`),
      {
        options: { url },
        response: {
          statusCode: 400,
          body: JSON.stringify({ error: { code: 400, message: 'API key not valid. Please pass a valid API key.' } })
        }
      }
    )
    mockGot.mockRejectedValueOnce(httpError)

    const result = await fetchBook(bookInput)

    expect(result).toBeNull()
    const [message, payload] = mockLogger.error.mock.calls[0]
    expect(message).toBe('Error fetching data Google Books API.')
    expect(payload).toEqual({
      message: 'Response code 400 (Bad Request): GET https://www.googleapis.com/books/v1/volumes?q=isbn:9780143127550&key=[REDACTED]&country=US',
      statusCode: 400,
      responseBody: '{"error":{"code":400,"message":"API key not valid. Please pass a valid API key."}}'
    })
    expect(JSON.stringify(payload)).not.toContain(secretKey)
  })

  it('should retry on 429 rate limit errors with exponential backoff', async () => {
    const bookInput = {
      isbn: '9780143127550',
      rating: '4'
    }

    const mockGoogleBooksResponse = {
      items: [{
        id: 'test-book-id',
        volumeInfo: { title: 'Test Book' }
      }]
    }

    // First two calls return 429, third call succeeds
    const rateLimitError = {
      response: {
        statusCode: 429,
        body: JSON.stringify({ error: { message: 'Rate limit exceeded' } })
      }
    }

    mockGot
      .mockRejectedValueOnce(rateLimitError)
      .mockRejectedValueOnce(rateLimitError)
      .mockResolvedValueOnce({ body: JSON.stringify(mockGoogleBooksResponse) })

    const fetchPromise = fetchBook(bookInput)

    // Fast-forward through delays
    await vi.runAllTimersAsync()

    const result = await fetchPromise

    // Should have retried and eventually succeeded
    expect(mockGot).toHaveBeenCalledTimes(3)
    expect(mockLogger.warn).toHaveBeenCalledTimes(2)
    expect(mockLogger.warn).toHaveBeenNthCalledWith(1, 'Rate limited (429) for ISBN 9780143127550, waiting 2000ms before retry 1/3')
    expect(mockLogger.warn).toHaveBeenNthCalledWith(2, 'Rate limited (429) for ISBN 9780143127550, waiting 4000ms before retry 2/3')
    expect(result).toEqual({
      book: mockGoogleBooksResponse.items[0],
      rating: '4'
    })
  })

  it('should retry on 503 service unavailable errors with exponential backoff', async () => {
    const bookInput = {
      isbn: '9780143127550',
      rating: '4'
    }

    const mockGoogleBooksResponse = {
      items: [{
        id: 'test-book-id',
        volumeInfo: { title: 'Test Book' }
      }]
    }

    const serviceUnavailableError = {
      response: {
        statusCode: 503,
        body: JSON.stringify({ error: { message: 'Service temporarily unavailable' } })
      }
    }

    mockGot
      .mockRejectedValueOnce(serviceUnavailableError)
      .mockResolvedValueOnce({ body: JSON.stringify(mockGoogleBooksResponse) })

    const fetchPromise = fetchBook(bookInput)

    // Fast-forward through delays
    await vi.runAllTimersAsync()

    const result = await fetchPromise

    // Should have retried and eventually succeeded
    expect(mockGot).toHaveBeenCalledTimes(2)
    expect(mockLogger.warn).toHaveBeenCalledWith('Rate limited (503) for ISBN 9780143127550, waiting 2000ms before retry 1/3')
    expect(result).toEqual({
      book: mockGoogleBooksResponse.items[0],
      rating: '4'
    })
  })

  it('treats 429 with Quota exceeded message as daily quota even without RESOURCE_EXHAUSTED status', async () => {
    const bookInput = {
      isbn: '9780143127550',
      rating: '4',
    }

    const quotaStyle429 = {
      response: {
        statusCode: 429,
        body: JSON.stringify({
          error: {
            code: 429,
            message: 'Quota exceeded for metric',
          },
        }),
      },
    }

    mockGot.mockRejectedValueOnce(quotaStyle429)

    const result = await fetchBook(bookInput)

    expect(mockGot).toHaveBeenCalledTimes(1)
    expect(mockLogger.error).toHaveBeenCalledWith(
      'Daily quota exceeded for Google Books API. ISBN 9780143127550 will not be fetched.',
      expect.objectContaining({ message: 'Quota exceeded for metric' }),
    )
    expect(result).toBeNull()
  })

  it('returns null from error body parser when response has no body', async () => {
    const bookInput = {
      isbn: '9780143127550',
      rating: '4',
    }

    mockGot.mockRejectedValueOnce({ response: { statusCode: 500 } })

    const result = await fetchBook(bookInput)

    expect(mockLogger.error).toHaveBeenCalledWith('Error fetching data Google Books API.', expect.anything())
    expect(result).toBeNull()
  })

  it('should not retry on daily quota exceeded errors', async () => {
    const bookInput = {
      isbn: '9780143127550',
      rating: '4'
    }

    const quotaExceededError = {
      response: {
        statusCode: 429,
        body: JSON.stringify({
          error: {
            code: 429,
            status: 'RESOURCE_EXHAUSTED',
            message: 'Quota exceeded for quota metric \'Queries\' and limit \'Queries per day\'',
            details: [{
              metadata: {
                quota_limit_value: '1000'
              }
            }]
          }
        })
      }
    }

    mockGot.mockRejectedValueOnce(quotaExceededError)

    const result = await fetchBook(bookInput)

    // Should not retry on quota exceeded
    expect(mockGot).toHaveBeenCalledTimes(1)
    expect(mockLogger.warn).not.toHaveBeenCalled()
    expect(mockLogger.error).toHaveBeenCalledWith(
      'Daily quota exceeded for Google Books API. ISBN 9780143127550 will not be fetched.',
      {
        message: 'Quota exceeded for quota metric \'Queries\' and limit \'Queries per day\'',
        quota_limit: '1000'
      }
    )
    expect(result).toBeNull()
  })

  it('should stop retrying after max retries on rate limit errors', async () => {
    const bookInput = {
      isbn: '9780143127550',
      rating: '4'
    }

    const rateLimitError = {
      response: {
        statusCode: 429,
        body: JSON.stringify({ error: { message: 'Rate limit exceeded' } })
      }
    }

    // All calls return 429
    mockGot.mockRejectedValue(rateLimitError)

    const fetchPromise = fetchBook(bookInput, 2) // Use maxRetries: 2

    // Fast-forward through delays
    await vi.runAllTimersAsync()

    const result = await fetchPromise

    // Should have retried maxRetries times
    expect(mockGot).toHaveBeenCalledTimes(2)
    expect(mockLogger.warn).toHaveBeenCalledTimes(1) // Only one retry attempt
    expect(mockLogger.error).toHaveBeenCalledWith(
      'Error fetching data Google Books API for ISBN 9780143127550 after 2 attempts.',
      {
        message: 'Unknown error',
        statusCode: 429,
        responseBody: '{"error":{"message":"Rate limit exceeded"}}',
      }
    )
    expect(result).toBeNull()
  })

  it('treats invalid JSON in a Google Books error body as absent quota metadata', async () => {
    const bookInput = {
      isbn: '9780143127550',
      rating: '4',
    }

    const badJsonError = {
      response: {
        statusCode: 500,
        body: '{not-json',
      },
    }

    mockGot.mockRejectedValueOnce(badJsonError)

    const result = await fetchBook(bookInput)

    expect(mockLogger.error).toHaveBeenCalledWith('Error fetching data Google Books API.', {
      message: 'Unknown error',
      statusCode: 500,
      responseBody: '{not-json',
    })
    expect(result).toBeNull()
  })

  it('should handle malformed JSON response', async () => {
    const bookInput = {
      isbn: '9780143127550',
      rating: '4'
    }

    const malformedJson = '{ invalid json }'
    mockGot.mockResolvedValue({ body: malformedJson })

    const result = await fetchBook(bookInput)

    // Should log error and return null due to JSON parse error
    expect(mockLogger.error).toHaveBeenCalledWith('Error fetching data Google Books API.', {
      message: expect.stringContaining('JSON'),
    })
    expect(result).toBeNull()
  })

  it('should handle single book with minimal data', async () => {
    const bookInput = {
      isbn: '9780143127550',
      rating: '3'
    }

    const mockMinimalResponse = {
      items: [
        {
          id: 'minimal-book-id',
          volumeInfo: {
            title: 'Minimal Book'
            // Missing other fields
          }
        }
      ]
    }

    mockGot.mockResolvedValue({ body: JSON.stringify(mockMinimalResponse) })

    const result = await fetchBook(bookInput)

    expect(result).toEqual({
      book: mockMinimalResponse.items[0],
      rating: '3'
    })
  })

  it('should handle multiple books in response (takes first)', async () => {
    const bookInput = {
      isbn: '9780143127550',
      rating: '5'
    }

    const mockMultipleBooksResponse = {
      items: [
        {
          id: 'first-book-id',
          volumeInfo: {
            title: 'First Book',
            authors: ['First Author']
          }
        },
        {
          id: 'second-book-id',
          volumeInfo: {
            title: 'Second Book',
            authors: ['Second Author']
          }
        }
      ]
    }

    mockGot.mockResolvedValue({ body: JSON.stringify(mockMultipleBooksResponse) })

    const result = await fetchBook(bookInput)

    // Should return the first book only
    expect(result).toEqual({
      book: mockMultipleBooksResponse.items[0],
      rating: '5'
    })
  })
}) 