// Stand-in for cloudflare:workers when the test runner loads the Worker.
// The real runtime provides WorkerEntrypoint and sets this.env from the constructor.
export class WorkerEntrypoint {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
}
