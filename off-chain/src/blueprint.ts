/**
 * The on-chain blueprint, bundled at build time from ../blueprint/plutus.json
 * (see scripts/bundle-blueprint.mjs), so the package carries its validators.
 */

import { bundledBlueprint } from "./blueprint.generated.js";

/** The parts of a CIP-57 blueprint this package reads. */
export interface Blueprint {
  preamble?: { title?: string; version?: string; [k: string]: unknown };
  validators: Array<{ title: string; compiledCode: string; hash: string; [k: string]: unknown }>;
  [k: string]: unknown;
}

export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

function blueprint(): Blueprint {
  if (!bundledBlueprint) {
    throw new Error(
      "No bundled blueprint: build the on-chain component first (`just build`).",
    );
  }
  return bundledBlueprint;
}

/** Unparameterised compiled code of the validator `<module>.<name>`. */
export function compiledCode(module: string, name = module): string {
  const prefix = `${module}.${name}.`;
  const v = blueprint().validators.find((x) => x.title.startsWith(prefix));
  if (!v) {
    const known = blueprint().validators.map((x) => x.title).join(", ");
    throw new Error(`Validator ${module}.${name} not in blueprint (${known})`);
  }
  return v.compiledCode;
}
