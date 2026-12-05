import { describe, it, expect } from 'vitest';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, Prisma } from '../../generated/prisma/client';
import {
  loggableError,
  framesOf,
  errorLabel,
  describeCaughtError,
  describeCaughtErrorWithStack,
  describePrismaError,
  describeStoreError,
  storeCall,
} from '../../utils/loggableError';

const SECRET_EMAIL = 'someone.private@example.org';
const SECRET_HASH = '$2a$12$abcdefghijklmnopqrstuuvwxyz0123456789ABCDEFGHIJKLMNO';

/** A REAL validation error: the generated client refuses the call before any connection is made. */
async function realValidationError(): Promise<Error> {
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: 'postgresql://nobody:nothing@127.0.0.1:1/none' }) });
  try {
    await prisma.user.update({
      where: { email: SECRET_EMAIL },
      data: { password: SECRET_HASH, notAColumn: true } as never,
    });
    throw new Error('expected a validation error');
  } catch (err) {
    return err as Error;
  } finally {
    await prisma.$disconnect();
  }
}

function smtpError(): Error {
  return Object.assign(new Error('550 5.1.1 <victim@example.com>: Recipient address rejected'), {
    code: 'EENVELOPE',
    command: 'RCPT TO',
    responseCode: 550,
    envelope: { to: ['victim@example.com'] },
  });
}

describe('loggableError', () => {
  it('a real Prisma validation error: name, operation and frames, never the message', async () => {
    const error = await realValidationError();
    expect(error.message).toContain(SECRET_EMAIL); // the premise
    const out = loggableError(error);
    expect(out.name).toBe('PrismaClientValidationError');
    expect(out.message).toBe('user.update() failed (arguments not logged)');
    const all = JSON.stringify(out);
    expect(all).not.toContain(SECRET_EMAIL);
    expect(all).not.toContain(SECRET_HASH);
    expect(out.stack?.split('\n').every((l) => /^\s+at \S/.test(l))).toBe(true);
  });

  it('a known request error: name, code, operation and model', () => {
    const error = new Prisma.PrismaClientKnownRequestError(
      `\nInvalid \`prisma.user.create()\` invocation:\n\n{ data: { email: "${SECRET_EMAIL}" } }\n\nUnique constraint failed`,
      { code: 'P2002', clientVersion: '7.0.0', meta: { modelName: 'User', target: ['email'] } },
    );
    expect(loggableError(error)).toMatchObject({
      name: 'PrismaClientKnownRequestError',
      code: 'P2002',
      message: 'user.create(), model User failed (arguments not logged)',
    });
    expect(JSON.stringify(loggableError(error))).not.toContain(SECRET_EMAIL);
  });

  it('an unknown request error and a panic are described by name, never their text', () => {
    const unknown = new Prisma.PrismaClientUnknownRequestError(
      `\nInvalid \`prisma.user.update()\` invocation:\n\n{ where: { email: "${SECRET_EMAIL}" } }`,
      { clientVersion: '7.0.0' },
    );
    expect(loggableError(unknown).message).toBe('user.update() failed (arguments not logged)');
    const panic = new Prisma.PrismaClientRustPanicError(`PANIC while rendering { email: "${SECRET_EMAIL}" }`, '7.0.0');
    const out = loggableError(panic);
    expect(out.message).toBe('Prisma query failed (arguments not logged)');
    expect(JSON.stringify(out)).not.toContain(SECRET_EMAIL);
  });

  it('a nodemailer error (command / responseCode): its codes, never the reply that names the address', () => {
    const out = loggableError(smtpError());
    expect(out.name).toBe('Error');
    expect(out.code).toBe('EENVELOPE');
    expect(out.message).toBe('EENVELOPE (SMTP 550)');
    expect(JSON.stringify(out)).not.toContain('victim@example.com');
    expect(out.stack?.split('\n').every((l) => /^\s+at \S/.test(l))).toBe(true);
  });

  it('a plain Error keeps its name, string code, message and whole stack', () => {
    const error = Object.assign(new TypeError('boom'), { code: 'ECONNREFUSED' });
    const out = loggableError(error);
    expect(out).toEqual({ name: 'TypeError', code: 'ECONNREFUSED', message: 'boom', stack: error.stack });
  });

  it('a code that is not a string is left out', () => {
    expect(loggableError(Object.assign(new Error('x'), { code: 42 })).code).toBeUndefined();
  });

  it('a string is its own message', () => {
    expect(loggableError('plain text')).toMatchObject({ name: undefined, code: undefined, message: 'plain text', stack: undefined });
  });

  it('null, undefined and other values are named by their type, never printed', () => {
    expect(loggableError(null).message).toBe('Non-error value thrown (null)');
    expect(loggableError(undefined).message).toBe('Non-error value thrown (undefined)');
    expect(loggableError({ token: 'SECRET' }).message).toBe('Non-error value thrown (object)');
    expect(loggableError(42).message).toBe('Non-error value thrown (number)');
  });
});

describe('describePrismaError', () => {
  it('reads the operation and the model, identifier characters only', () => {
    expect(describePrismaError('Invalid `prisma.serverMember.upsert()` invocation: x', { modelName: 'ServerMember' }))
      .toBe('serverMember.upsert(), model ServerMember failed (arguments not logged)');
  });

  it('refuses a model name that is not an identifier', () => {
    expect(describePrismaError('x', { modelName: 'a b; c' })).toBe('Prisma query failed (arguments not logged)');
  });

  it('answers a fixed sentence for anything unreadable', () => {
    expect(describePrismaError(undefined, null)).toBe('Prisma query failed (arguments not logged)');
  });
});

describe('describeCaughtError', () => {
  it('is the message of an ordinary error, a string as it is, the type of anything else', () => {
    expect(describeCaughtError(new Error('Redis is down'))).toBe('Redis is down');
    expect(describeCaughtError('text')).toBe('text');
    expect(describeCaughtError(null)).toBe('Non-error value thrown (null)');
    expect(describeCaughtError({ a: 1 })).toBe('Non-error value thrown (object)');
  });

  it('describes a Prisma error and an SMTP error without their message', async () => {
    expect(describeCaughtError(await realValidationError())).toBe('user.update() failed (arguments not logged)');
    expect(describeCaughtError(smtpError())).toBe('EENVELOPE (SMTP 550)');
  });
});

describe('describeCaughtErrorWithStack', () => {
  it('is the label, the message and the frames of an error', () => {
    const error = Object.assign(new Error('boom'), { code: 'EFAIL' });
    const lines = describeCaughtErrorWithStack(error).split('\n');
    expect(lines[0]).toBe('Error [EFAIL]: boom');
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.slice(1).every((l) => /^\s+at \S/.test(l))).toBe(true);
  });

  it('leaves the arguments of a Prisma call out of the line and of the frames', async () => {
    const text = describeCaughtErrorWithStack(await realValidationError());
    expect(text.split('\n')[0]).toBe('PrismaClientValidationError: user.update() failed (arguments not logged)');
    expect(text).not.toContain(SECRET_EMAIL);
    expect(text).not.toContain(SECRET_HASH);
  });

  it('a value that is not an error is one line', () => {
    expect(describeCaughtErrorWithStack('text')).toBe('Error: text');
    expect(describeCaughtErrorWithStack(null)).toBe('Error: Non-error value thrown (null)');
  });
});

/** An object whose read of one property throws. */
function throwingGetter(property: string, on: object = {}): object {
  return Object.defineProperty(on, property, {
    get() {
      throw new Error('this property cannot be read');
    },
  });
}

/** An object every read of which throws. */
function revokedProxy(): object {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

/** An object whose property answers the listed values in turn, then the last one for ever. */
function changingGetter(property: string, values: unknown[], on: object = {}): object {
  let reads = 0;
  return Object.defineProperty(on, property, {
    get() {
      const value = values[Math.min(reads, values.length - 1)];
      reads += 1;
      return value;
    },
  });
}

// A describer runs inside catch blocks, rejection handlers and 'error'
// listeners: a throw of its own would turn a handled failure into an
// unhandled one.
describe('a value that cannot be read', () => {
  const unreadable: Array<[string, () => unknown]> = [
    ['a name that throws', () => throwingGetter('name')],
    ['a code that throws', () => throwingGetter('code')],
    ['a message that throws', () => throwingGetter('message')],
    ['a stack that throws', () => throwingGetter('stack')],
    ['a command that throws', () => throwingGetter('command')],
    ['a meta that throws on a Prisma-named error', () => throwingGetter('meta', { name: 'PrismaClientKnownRequestError', message: 'x' })],
    ['inner errors that throw on an error with no message', () => throwingGetter('errors', new Error(''))],
    ['inner errors that are a revoked proxy', () => Object.assign(new Error(''), { errors: revokedProxy() })],
    ['a revoked proxy', revokedProxy],
    ['an AggregateError that holds a revoked proxy', () => new AggregateError([revokedProxy()], '')],
    ['inner errors whose every read throws', () => Object.assign(new Error(''), {
      errors: new Proxy([], { get() { throw new Error('this cannot be read'); } }),
    })],
    ['a cause that is a revoked proxy', () => Object.assign(new Error('x'), { cause: revokedProxy() })],
    ['store metadata that is a revoked proxy', () => Object.assign(new Error('x'), { $metadata: revokedProxy() })],
    ['a message that is a text on the first read only', () => changingGetter('message', ['first answer', 42])],
    ['a name that is a text on the first read only', () => changingGetter('name', ['TypeError', 42])],
    ['a stack that is a text on the first read only', () => changingGetter('stack', ['Error: x\n    at f (a.js:1:1)', 42], { name: 'Error', message: 'x' })],
  ];

  it.each(unreadable)('%s: every describer answers a text and none throws', (_label, make) => {
    for (const describeIt of [describeCaughtError, errorLabel, describeStoreError]) {
      let text: unknown;
      expect(() => {
        text = describeIt(make());
      }).not.toThrow();
      expect(typeof text).toBe('string');
      expect(text).not.toBe('');
      expect(text).not.toContain('\n');
    }
    // the form with the stack: one line of text, then frames only (a real
    // Error among these values still has a stack that can be read)
    let withStack = '';
    expect(() => {
      withStack = describeCaughtErrorWithStack(make());
    }).not.toThrow();
    const [head, ...frames] = withStack.split('\n');
    expect(head).not.toBe('');
    expect(frames.every((line) => /^\s+at \S/.test(line))).toBe(true);
    expect(() => loggableError(make())).not.toThrow();
    expect(() => framesOf(make())).not.toThrow();
  });

  it('says that the value could not be read', () => {
    expect(describeCaughtError(revokedProxy())).toBe('Unreadable error value');
    expect(describeCaughtErrorWithStack(revokedProxy())).toBe('Error: Unreadable error value');
    expect(errorLabel(revokedProxy())).toBe('Error');
    expect(describeStoreError(revokedProxy())).toBe('unknown error');
    expect(loggableError(revokedProxy())).toEqual({ name: undefined, code: undefined, message: 'Unreadable error value', stack: undefined });
    expect(framesOf(revokedProxy())).toBeUndefined();
  });

  it('an inner error that cannot be read is still counted, and the outer one named', () => {
    expect(describeCaughtError(new AggregateError([revokedProxy(), new Error('x')], ''))).toBe('AggregateError of Error, Error');
  });

  it('inner errors that cannot be read leave the name and the code', () => {
    const err = throwingGetter('errors', Object.assign(new Error(''), { code: 'ECONNREFUSED' }));
    expect(describeCaughtError(err)).toBe('Error [ECONNREFUSED]');
  });

  it('a Prisma model name that cannot be read is left out, the operation stays', () => {
    expect(describePrismaError('Invalid `prisma.user.update()` invocation', throwingGetter('modelName')))
      .toBe('user.update() failed (arguments not logged)');
    expect(describePrismaError('x', revokedProxy())).toBe('Prisma query failed (arguments not logged)');
  });

  it('a Prisma error whose meta cannot be read keeps its name, code and operation', () => {
    const err = throwingGetter('meta', {
      name: 'PrismaClientKnownRequestError',
      code: 'P2002',
      message: 'Invalid `prisma.user.create()` invocation',
    });
    expect(loggableError(err)).toMatchObject({
      name: 'PrismaClientKnownRequestError',
      code: 'P2002',
      message: 'user.create() failed (arguments not logged)',
    });
  });

  it('a property that answers differently on a second read is read once', () => {
    expect(describeCaughtError(changingGetter('message', ['first answer', 42]))).toBe('first answer');
    expect(errorLabel(changingGetter('name', ['TypeError', 42]))).toBe('TypeError');
    expect(framesOf(changingGetter('stack', ['Error: x\n    at f (a.js:1:1)', 42], { name: 'Error', message: 'x' })))
      .toBe('    at f (a.js:1:1)');
  });

  it('an SMTP-shaped error whose description is not a text is unreadable, never a throw', () => {
    // `command` is a text when this module reads it and gone when the e-mail describer does,
    // which then answers the error's message: a number here
    const err = changingGetter('command', ['RCPT TO', undefined], Object.assign(new Error('x'), { message: 42 }));
    expect(describeCaughtError(err)).toBe('Unreadable error value');
  });

  it('a failed object-store call is still rethrown described', async () => {
    const unreadable = revokedProxy();
    const thrown = await storeCall(() => Promise.reject(unreadable)).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe('The object store call failed (unknown error)');
    expect((thrown as Error).cause).toBe(unreadable);
  });

  it('a readable value is described as before', () => {
    const err = Object.assign(new Error('connect failed'), { code: 'ECONNRESET' });
    expect(describeCaughtError(err)).toBe('connect failed');
    expect(errorLabel(err)).toBe('Error [ECONNRESET]');
    expect(describeCaughtErrorWithStack(err).split('\n')[0]).toBe('Error [ECONNRESET]: connect failed');
    expect(describeStoreError(err)).toBe('Error, ECONNRESET');
  });
});
