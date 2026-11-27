// `@forkscript/content-mapper`: the TypeScript 7.1 content mapper for ForkScript `.fork` programs, and the pieces it
// is built from. TypeScript runs the mapper itself (see this package's README); the runtime loaders are
// `@forkscript/content-mapper/bun`, `/vite`, and `/node`.

export { transformFork, MAIN, PROGRAM, type TransformOptions } from "./transform.js"
export { openProject, transformOptions, globalNames, type ForkScriptMapperOptions, type Project } from "./project.js"
export { FORBIDDEN_GLOBALS, GUEST_BUILTINS, forbiddenGlobals, type Target } from "./globals.js"
export { forkModule, isForkFile } from "./module.js"
export { topLevelStatements, topLevelTypeDeclarations, topLevelValueImports, type Statement, type StatementKind } from "./scanner.js"
export {
  DiagnosticCode,
  DiagnosticDirectivePolicy,
  FrameReader,
  type Frame,
  SpanMapKind,
  frame,
  type DiagnosticDirectiveTuple,
  type MapperDiagnostic,
  type OpenProjectResult,
  type OptionDiagnostic,
  type SpanMapTuple,
  type TransformResult,
} from "./protocol.js"
export { VERSION } from "./version.js"
