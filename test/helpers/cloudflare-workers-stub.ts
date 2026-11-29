// Minimal Node stand-in for the `cloudflare:workers` module, so Worker and Durable Object code
// can be imported by Vitest's Node environment. Only the surface our code touches is provided.
export class DurableObject<E = unknown> {
  protected ctx: DurableObjectState;
  protected env: E;
  constructor(ctx: DurableObjectState, env: E) {
    this.ctx = ctx;
    this.env = env;
  }
}
