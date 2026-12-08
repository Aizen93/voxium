import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import { queryString, queryInt } from '../../utils/query';
import { BadRequestError } from '../../utils/errors';
import { errorHandler } from '../../middleware/errorHandler';

describe('queryString', () => {
  it('returns the string value when a single string is present', () => {
    expect(queryString({ query: { search: 'hello' } }, 'search')).toBe('hello');
    expect(queryString({ query: { search: '' } }, 'search')).toBe('');
  });

  it('returns undefined when the parameter is absent', () => {
    expect(queryString({ query: {} }, 'search')).toBeUndefined();
    expect(queryString({ query: { search: undefined } }, 'search')).toBeUndefined();
    expect(queryString({}, 'search')).toBeUndefined();
  });

  it('works with null-prototype objects produced by Node querystring', () => {
    const query = Object.assign(Object.create(null), { search: 'voxium' });
    expect(queryString({ query }, 'search')).toBe('voxium');
    expect(queryString({ query }, 'missing')).toBeUndefined();
  });

  it('ignores inherited Object.prototype property names', () => {
    expect(queryString({ query: {} }, 'toString')).toBeUndefined();
    expect(queryString({ query: {} }, 'constructor')).toBeUndefined();
  });

  it('throws BadRequestError when the parameter is an array (repeated parameter)', () => {
    expect(() => queryString({ query: { search: ['a', 'b'] } }, 'search')).toThrow(BadRequestError);
    expect(() => queryString({ query: { search: ['a', 'b'] } }, 'search')).toThrow('Invalid search parameter');
    expect(() => queryString({ query: { search: ['only-one'] } }, 'search')).toThrow(BadRequestError);
    expect(() => queryString({ query: { search: [] } }, 'search')).toThrow(BadRequestError);
  });

  it('throws BadRequestError when the parameter is an object or nested query parameter', () => {
    expect(() => queryString({ query: { search: { nested: 'val' } } }, 'search')).toThrow(BadRequestError);
    expect(() => queryString({ query: { search: Object.assign(Object.create(null), { a: '1' }) } }, 'search')).toThrow(BadRequestError);
  });

  it('throws BadRequestError for bracketed keys produced by Express 5 simple query parser', () => {
    expect(() => queryString({ query: { 'search[]': 'a' } }, 'search')).toThrow(BadRequestError);
    expect(() => queryString({ query: { 'search[foo]': 'bar' } }, 'search')).toThrow(BadRequestError);
    expect(() => queryString({ query: { search: 'a', 'search[foo]': 'b' } }, 'search')).toThrow(BadRequestError);
    expect(() => queryString({ query: { search_extra: 'ok' } }, 'search')).not.toThrow();
  });

  it('throws BadRequestError for non-string primitive or null values', () => {
    expect(() => queryString({ query: { search: null } }, 'search')).toThrow(BadRequestError);
    expect(() => queryString({ query: { search: 123 } }, 'search')).toThrow(BadRequestError);
    expect(() => queryString({ query: { search: true } }, 'search')).toThrow(BadRequestError);
  });
});

describe('queryInt', () => {
  it('returns defaultValue when absent, empty, or non-numeric', () => {
    expect(queryInt({ query: {} }, 'limit', { defaultValue: 20, min: 1, max: 100 })).toBe(20);
    expect(queryInt({ query: { limit: '' } }, 'limit', { defaultValue: 20, min: 1, max: 100 })).toBe(20);
    expect(queryInt({ query: { limit: 'abc' } }, 'limit', { defaultValue: 20, min: 1, max: 100 })).toBe(20);
  });

  it('parses valid integer strings and applies min/max clamping', () => {
    expect(queryInt({ query: { limit: '25' } }, 'limit', { defaultValue: 20, min: 1, max: 100 })).toBe(25);
    expect(queryInt({ query: { limit: '500' } }, 'limit', { defaultValue: 20, min: 1, max: 100 })).toBe(100);
    expect(queryInt({ query: { page: '0' } }, 'page', { defaultValue: 1, min: 1 })).toBe(1);
    expect(queryInt({ query: { page: '-3' } }, 'page', { defaultValue: 1, min: 1 })).toBe(1);
  });

  it('throws BadRequestError on repeated or nested integer parameters', () => {
    expect(() => queryInt({ query: { limit: ['10', '20'] } }, 'limit', { defaultValue: 20, min: 1, max: 100 })).toThrow(BadRequestError);
    expect(() => queryInt({ query: { limit: { min: '10' } } }, 'limit', { defaultValue: 20, min: 1, max: 100 })).toThrow(BadRequestError);
    expect(() => queryInt({ query: { 'limit[]': '10' } }, 'limit', { defaultValue: 20, min: 1, max: 100 })).toThrow(BadRequestError);
  });
});

describe('Express query parser integration', () => {
  function createTestApp(parser?: 'simple' | 'extended') {
    const app = express();
    if (parser) app.set('query parser', parser);
    app.get('/items', (req, res, next) => {
      try {
        const search = queryString(req, 'search');
        const page = queryInt(req, 'page', { defaultValue: 1, min: 1 });
        res.json({ success: true, search: search ?? null, page });
      } catch (err) {
        next(err);
      }
    });
    app.use(errorHandler);
    return app;
  }

  it.each(['simple', 'extended'] as const)('handles valid, missing, repeated, and nested params under %s parser', async (parser) => {
    const app = createTestApp(parser);

    const valid = await request(app).get('/items?search=voxium&page=3');
    expect(valid.status).toBe(200);
    expect(valid.body).toEqual({ success: true, search: 'voxium', page: 3 });

    const missing = await request(app).get('/items');
    expect(missing.status).toBe(200);
    expect(missing.body).toEqual({ success: true, search: null, page: 1 });

    const repeated = await request(app).get('/items?search=a&search=b');
    expect(repeated.status).toBe(400);
    expect(repeated.body).toEqual({ success: false, error: 'Invalid search parameter' });

    const bracketArray = await request(app).get('/items?search[]=a');
    expect(bracketArray.status).toBe(400);
    expect(bracketArray.body).toEqual({ success: false, error: 'Invalid search parameter' });

    const nested = await request(app).get('/items?search[foo]=bar');
    expect(nested.status).toBe(400);
    expect(nested.body).toEqual({ success: false, error: 'Invalid search parameter' });
  });
});
