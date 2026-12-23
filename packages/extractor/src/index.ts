// Two-tier extraction. Layer 1: deterministic parsers (not yet implemented).
// Layer 2: pluggable runner for hard cases; production runner is an ephemeral Pomar seat.
export interface ExtractionRequest { batchDir: string; files: readonly string[] }
export interface ExtractionResult { file: string; evidence: unknown; confidence: number }

export interface ExtractionRunner {
  extract(req: ExtractionRequest): Promise<readonly ExtractionResult[]>;
}

// Mock runner for CI/unit tests. The live Pomar runner (acp-bridge, ro mount, network restricted,
// host fs/terminal callbacks disabled, clean shutdown on EOF) is deferred until the pinned Pomar build is verified.
export class MockRunner implements ExtractionRunner {
  private readonly canned: Readonly<Record<string, ExtractionResult>>;
  constructor(canned: Readonly<Record<string, ExtractionResult>>) { this.canned = canned; }
  async extract(req: ExtractionRequest): Promise<readonly ExtractionResult[]> {
    return req.files.map((f) => {
      // Own entries only: names like "toString" must not resolve to inherited properties.
      const r = Object.hasOwn(this.canned, f) ? this.canned[f] : undefined;
      if (!r) throw new Error(`no canned result for ${f}`);
      return r;
    });
  }
}
