import type {
  ActingContext,
  ActingNext,
  ActingOutcome,
  MiddlewareBase,
  ReasoningAfterContext,
  ReasoningAfterResult,
  ReasoningBeforeResult,
  ReasoningContext,
} from './types';

/**
 * The middleware chain (docs/huntian/arch.md — "The middleware chain").
 *
 * Ordering, matching the spec exactly:
 * - `onSystemPrompt` is a pipeline: registration order, each receives the
 *   previous output.
 * - `onReasoning` runs outside → inside, i.e. REVERSE registration order;
 *   the first veto wins and later middleware do not run.
 * - `onReasoningAfter` unwinds inside → outside, i.e. registration order.
 * - `onActing` is an onion with the last-registered middleware outermost
 *   (consistent with onReasoning). A middleware that returns without calling
 *   `next` short-circuits execution — the DENIED pattern; the loop writes the
 *   synthetic tool-result.
 */
export class MiddlewareChain {
  private readonly middlewares: MiddlewareBase[] = [];

  constructor(middlewares: Iterable<MiddlewareBase> = []) {
    for (const middleware of middlewares) this.use(middleware);
  }

  use(middleware: MiddlewareBase): this {
    if (this.middlewares.some(existing => existing.name === middleware.name)) {
      throw new Error(`Middleware "${middleware.name}" is already registered.`);
    }
    this.middlewares.push(middleware);
    return this;
  }

  get size(): number {
    return this.middlewares.length;
  }

  names(): string[] {
    return this.middlewares.map(middleware => middleware.name);
  }

  async runOnSystemPrompt(prompt: string): Promise<string> {
    let current = prompt;
    for (const middleware of this.middlewares) {
      if (!middleware.onSystemPrompt) continue;
      current = await middleware.onSystemPrompt(current);
    }
    return current;
  }

  /**
   * Returns either a veto (turn ends without a model call) or the messages
   * the loop should send — possibly replaced by an outer middleware.
   */
  async runOnReasoning(
    ctx: ReasoningContext,
  ): Promise<{ veto: { text: string } } | { messages: typeof ctx.messages }> {
    let messages = ctx.messages;
    for (let i = this.middlewares.length - 1; i >= 0; i -= 1) {
      const middleware = this.middlewares[i];
      if (!middleware.onReasoning) continue;
      const result: ReasoningBeforeResult | void = await middleware.onReasoning({ ...ctx, messages });
      if (!result) continue;
      if ('veto' in result) return { veto: result.veto };
      messages = result.messages;
    }
    return { messages };
  }

  async runOnReasoningAfter(
    ctx: ReasoningAfterContext,
  ): Promise<ReasoningAfterResult | undefined> {
    let current: ReasoningAfterContext = ctx;
    let replaced: ReasoningAfterResult | undefined;
    for (const middleware of this.middlewares) {
      if (!middleware.onReasoningAfter) continue;
      const result: ReasoningAfterResult | void = await middleware.onReasoningAfter(current);
      if (result && result.assistantMessage) {
        replaced = { assistantMessage: result.assistantMessage };
        current = { ...current, assistantMessage: result.assistantMessage };
      }
    }
    return replaced;
  }

  /**
   * Wraps the tool executor. `core` performs validation + execution; it is
   * only reached if every middleware delegates via `next()`.
   */
  async runOnActing(ctx: ActingContext, core: ActingNext): Promise<ActingOutcome> {
    let next: ActingNext = core;
    for (const middleware of this.middlewares) {
      if (!middleware.onActing) continue;
      const inner = next;
      const hook = middleware.onActing.bind(middleware);
      next = () => hook(ctx, inner);
    }
    return next();
  }
}
