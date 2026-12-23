import { changeResult, hostEffect, recoveryState, runState, type Semantic } from '@/domain/vocabulary';

export function recordedRecovery(state: string): Semantic {
  const semantic = recoveryState(state);
  if (state === 'not_required') return {
    ...semantic, description: 'No recovery hold required. An in-flight Run may still lock the object.',
  };
  if (state === 'unresolved') return {
    ...semantic, description: 'No release recorded for this recovery hold.',
  };
  if (state === 'resolved') return {
    ...semantic, description: 'The hold was released. That does not prove repair or change the original result.',
  };
  return semantic;
}

export function recordedResult(result: string): Semantic {
  if (result !== 'recovery_required') return changeResult(result);
  return {
    ...changeResult(result),
    description: 'The original attempt required recovery. See the Change for the hold state.',
  };
}

export function recordedState(state: string): Semantic {
  if (state === 'rolled_back' || state === 'recovery_required') return recordedResult(state);
  if (state === 'rolling_back' || state === 'rollback_verifying') {
    return {
      label: state === 'rolling_back' ? 'rolling back' : 'verifying rollback',
      tone: 'warn', description: 'Rollback was not yet proven.',
    };
  }
  return runState(state);
}

export function recordedEffect(effect: string): Semantic {
  return effect === 'none'
    ? { ...hostEffect('none'), label: 'none recorded', description: 'No host effect recorded.' }
    : hostEffect(effect);
}

export function recordIdError(kind: string, id: string): string | null {
  if (kind === 'change' && id === 'recovery-holds') {
    return '“recovery-holds” names the holds list. Enter an individual Change ID.';
  }
  // React Router unescapes %2F in route parameters even when the ID contained it literally.
  if (/%2f/i.test(id)) return 'The route cannot distinguish %2F from a slash. Check the original ID.';
  if (id !== id.trim() || id === '.' || id === '..' || /[/\\\p{Cc}\p{Cs}]/u.test(id)) {
    return 'Enter a single record ID without surrounding whitespace, not a path or URL.';
  }
  return null;
}
