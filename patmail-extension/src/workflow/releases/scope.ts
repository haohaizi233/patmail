// Reuse Phase 14.7 trusted account scope helpers directly — zero algorithm duplication.

export {
  DESIGN_SCOPE_PREFIX,
  buildTrustedDesignScope,
  isSamePersistentScope,
  isSessionScopeValid,
  isValidDesignScopeKey,
  redactScopeKey,
  type BuildTrustedDesignScopeOptions,
  type TrustedDesignScope,
} from '../designs/scope'
