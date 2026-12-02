import type { CdpPseudoState } from '@/types/zspect';

const STYLE_TAG_ATTR = 'data-zspect-pseudo-lock';

const STATE_ATTR_MAP: Record<CdpPseudoState, string> = {
  hover: 'data-zspect-force-hover',
  focus: 'data-zspect-force-focus',
  active: 'data-zspect-force-active',
  'focus-within': 'data-zspect-force-focus-within',
};

const STATE_REGEX_MAP: Record<CdpPseudoState, RegExp> = {
  hover: /:hover\b/g,
  focus: /:focus(?!-within\b|-visible\b)/g,
  active: /:active\b/g,
  'focus-within': /:focus-within\b/g,
};

export function splitTopLevelSelectors(selectorText: string): string[] {
  const parts: string[] = [];
  let current = '';
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < selectorText.length; i++) {
    const ch = selectorText[i]!;
    if (quote) {
      current += ch;
      if (ch === '\\' && i + 1 < selectorText.length) {
        current += selectorText[++i]!;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === '(') {
      parenDepth++;
      current += ch;
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      current += ch;
    } else if (ch === '[') {
      bracketDepth++;
      current += ch;
    } else if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      current += ch;
    } else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

export function rewriteSelectorForForcedStates(
  selectorText: string,
  states: CdpPseudoState[],
): string | null {
  if (states.length === 0) return null;

  const selectors = splitTopLevelSelectors(selectorText);
  const clonedSelectors: string[] = [];

  for (const rawSel of selectors) {
    const trimmed = rawSel.trim();
    if (!trimmed) continue;

    let rewritten = trimmed;
    let matchedAny = false;

    for (const st of states) {
      const re = STATE_REGEX_MAP[st];
      re.lastIndex = 0;
      if (re.test(rewritten)) {
        matchedAny = true;
        re.lastIndex = 0;
        rewritten = rewritten.replace(re, `[${STATE_ATTR_MAP[st]}="true"]`);
      }
    }

    if (matchedAny) {
      clonedSelectors.push(rewritten);
    }
  }

  return clonedSelectors.length > 0 ? clonedSelectors.join(', ') : null;
}

function collectClonedRulesFromList(
  rules: CSSRuleList,
  states: CdpPseudoState[],
  out: string[],
): void {
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (!rule) continue;

    if (typeof CSSStyleRule !== 'undefined' && rule instanceof CSSStyleRule) {
      const clonedSel = rewriteSelectorForForcedStates(rule.selectorText, states);
      if (clonedSel && rule.style.cssText) {
        out.push(`${clonedSel} { ${rule.style.cssText} }`);
      }
    } else if (
      typeof CSSMediaRule !== 'undefined' &&
      rule instanceof CSSMediaRule
    ) {
      const inner: string[] = [];
      collectClonedRulesFromList(rule.cssRules, states, inner);
      if (inner.length > 0) {
        out.push(`@media ${rule.conditionText} { ${inner.join('\n')} }`);
      }
    } else if (
      typeof CSSSupportsRule !== 'undefined' &&
      rule instanceof CSSSupportsRule
    ) {
      const inner: string[] = [];
      collectClonedRulesFromList(rule.cssRules, states, inner);
      if (inner.length > 0) {
        out.push(`@supports ${rule.conditionText} { ${inner.join('\n')} }`);
      }
    } else if (
      typeof CSSContainerRule !== 'undefined' &&
      rule instanceof CSSContainerRule
    ) {
      const inner: string[] = [];
      collectClonedRulesFromList(rule.cssRules, states, inner);
      if (inner.length > 0) {
        const containerHeader = [rule.containerName, rule.conditionText].filter(Boolean).join(' ');
        out.push(`@container ${containerHeader} { ${inner.join('\n')} }`);
      }
    } else if ('cssRules' in rule && (rule as CSSGroupingRule).cssRules) {
      collectClonedRulesFromList((rule as CSSGroupingRule).cssRules, states, out);
    }
  }
}

export class PseudoStateLocker {
  private markedElements = new Set<HTMLElement>();
  private injectedStyles: HTMLStyleElement[] = [];

  apply(target: HTMLElement, states: CdpPseudoState[]): void {
    this.clear();
    if (states.length === 0) return;

    // Mark element (and ancestor chain for :hover / :focus-within so descendant selectors like `.parent:hover .tip` also match)
    const applyAttr = (el: HTMLElement, attr: string) => {
      el.setAttribute(attr, 'true');
      this.markedElements.add(el);
    };

    for (const st of states) {
      const attr = STATE_ATTR_MAP[st];
      applyAttr(target, attr);
      if (st === 'hover' || st === 'focus-within') {
        let parent = target.parentElement;
        while (parent && parent !== document.documentElement) {
          applyAttr(parent, attr);
          parent = parent.parentElement;
        }
      }
    }

    // Collect cloned rules from accessible document stylesheets, adoptedStyleSheets, and open ShadowRoot
    const rootNode = target.getRootNode();
    const sheetLists: Array<StyleSheetList | readonly CSSStyleSheet[]> = [document.styleSheets];
    if ('adoptedStyleSheets' in document && Array.isArray(document.adoptedStyleSheets)) {
      sheetLists.push(document.adoptedStyleSheets);
    }
    if (rootNode instanceof ShadowRoot) {
      if (rootNode.styleSheets) sheetLists.push(rootNode.styleSheets);
      if ('adoptedStyleSheets' in rootNode && Array.isArray(rootNode.adoptedStyleSheets)) {
        sheetLists.push(rootNode.adoptedStyleSheets);
      }
    }

    const clonedRules: string[] = [];
    for (const sheetList of sheetLists) {
      for (let i = 0; i < sheetList.length; i++) {
        const sheet = sheetList[i];
        if (!sheet) continue;
        // Skip our own injected lock style tags
        const owner = sheet.ownerNode;
        if (owner instanceof Element && owner.hasAttribute(STYLE_TAG_ATTR)) continue;
        try {
          const cssRules = (sheet as CSSStyleSheet).cssRules;
          if (cssRules) {
            collectClonedRulesFromList(cssRules, states, clonedRules);
          }
        } catch {
          // Cross-origin stylesheet — skip safely without throwing
        }
      }
    }

    if (clonedRules.length > 0) {
      const styleEl = document.createElement('style');
      styleEl.setAttribute(STYLE_TAG_ATTR, 'true');
      styleEl.textContent = clonedRules.join('\n');
      const mountTarget =
        rootNode instanceof ShadowRoot ? rootNode : document.head || document.documentElement;
      mountTarget.appendChild(styleEl);
      this.injectedStyles.push(styleEl);
    }
  }

  clear(): void {
    for (const el of this.markedElements) {
      for (const attr of Object.values(STATE_ATTR_MAP)) {
        el.removeAttribute(attr);
      }
    }
    this.markedElements.clear();

    for (const styleEl of this.injectedStyles) {
      styleEl.remove();
    }
    this.injectedStyles = [];
  }
}
