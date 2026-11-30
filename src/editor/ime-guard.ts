export interface IMEKeyEventLike {
  key?: string;
  keyCode?: number;
  which?: number;
  isComposing?: boolean;
  timeStamp?: number;
  preventDefault?: () => void;
  stopPropagation?: () => void;
}

export interface IMEInputEventLike {
  inputType?: string;
  isComposing?: boolean;
  timeStamp?: number;
  preventDefault?: () => void;
  stopPropagation?: () => void;
}

export interface IMEGuard {
  readonly isComposing: boolean;
  onCompositionStart(): void;
  onCompositionEnd(timeStamp?: number): void;
  onKeyUp(event?: IMEKeyEventLike): void;
  onPointerDown(): void;
  onBlur(): void;
  handleKeyDown(event: IMEKeyEventLike): 'allow' | 'composing' | 'swallow';
  shouldSuppressBeforeInput(event: IMEInputEventLike): boolean;
}

const POST_COMPOSITION_WINDOW_MS = 80;
const ENTER_BEFOREINPUT_SUPPRESS_MS = 35;

export function isIMEConfirmEvent(event: {
  isComposing?: boolean;
  keyCode?: number;
  which?: number;
  key?: string;
  nativeEvent?: {
    isComposing?: boolean;
    keyCode?: number;
    which?: number;
    key?: string;
  };
}): boolean {
  const target = event.nativeEvent ?? event;
  const keyCode = target.keyCode ?? target.which;
  return Boolean(target.isComposing) || keyCode === 229 || target.key === 'Process';
}

export function createIMEGuard(now: () => number = () => performance.now()): IMEGuard {
  let composing = false;
  let pendingPostCompositionKey = false;
  let compositionEndedAt = -Infinity;
  let suppressEnterBeforeInputUntil = -Infinity;

  return {
    get isComposing() {
      return composing;
    },
    onCompositionStart() {
      composing = true;
      pendingPostCompositionKey = false;
      suppressEnterBeforeInputUntil = -Infinity;
    },
    onCompositionEnd(_timeStamp?: number) {
      composing = false;
      pendingPostCompositionKey = true;
      compositionEndedAt = now();
    },
    onKeyUp(_event?: IMEKeyEventLike) {
      pendingPostCompositionKey = false;
    },
    onPointerDown() {
      pendingPostCompositionKey = false;
      suppressEnterBeforeInputUntil = -Infinity;
    },
    onBlur() {
      composing = false;
      pendingPostCompositionKey = false;
      suppressEnterBeforeInputUntil = -Infinity;
    },
    handleKeyDown(event: IMEKeyEventLike) {
      if (composing || event.isComposing) {
        event.stopPropagation?.();
        return 'composing';
      }
      const keyCode = event.keyCode ?? event.which;
      if (keyCode === 229 || event.key === 'Process') {
        pendingPostCompositionKey = false;
        event.preventDefault?.();
        event.stopPropagation?.();
        return 'swallow';
      }
      if (pendingPostCompositionKey) {
        pendingPostCompositionKey = false;
        if (
          now() - compositionEndedAt < POST_COMPOSITION_WINDOW_MS &&
          (event.key === 'Enter' || event.key === 'Escape' || event.key === 'Tab')
        ) {
          if (event.key === 'Enter') {
            suppressEnterBeforeInputUntil = now() + ENTER_BEFOREINPUT_SUPPRESS_MS;
          }
          event.preventDefault?.();
          event.stopPropagation?.();
          return 'swallow';
        }
      }
      return 'allow';
    },
    shouldSuppressBeforeInput(event: IMEInputEventLike) {
      if (event.inputType !== 'insertParagraph' && event.inputType !== 'insertLineBreak') {
        return false;
      }
      if (composing || event.isComposing || now() <= suppressEnterBeforeInputUntil) {
        suppressEnterBeforeInputUntil = -Infinity;
        event.preventDefault?.();
        event.stopPropagation?.();
        return true;
      }
      return false;
    },
  };
}
