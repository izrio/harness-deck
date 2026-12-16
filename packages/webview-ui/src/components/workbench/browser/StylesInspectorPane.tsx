/**
 * Elements 检查器 Styles 标签页：
 * 支持 `element.style` 勾选启停与增改表单、CDP 匹配规则及继承规则、以及带色块预览的 CSS 值渲染。
 */
import { useState, type FormEvent, type ReactNode } from 'react';
import type { BrowserCssDeclaration, BrowserCssRule, BrowserDomElement } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import { postToHost } from '../../../vscode.ts';
import { isCssColorValue, parseInlineStyleDeclarations } from './domTreeModel.ts';

export function CssValueWithSwatch({ value }: { readonly value: string }): ReactNode {
  const showSwatch = isCssColorValue(value);
  return (
    <span className="inline-flex items-center gap-1 align-baseline text-ink">
      {showSwatch ? (
        <span
          aria-hidden="true"
          className="inline-block size-2.5 shrink-0 translate-y-[1px] rounded-xs border border-line-strong"
          style={{ backgroundColor: value }}
        />
      ) : null}
      <span>{value}</span>
    </span>
  );
}

export interface StylesInspectorPaneProps {
  readonly element: BrowserDomElement;
  readonly running: boolean;
  readonly readOnly: boolean;
  readonly styleProp: string;
  readonly styleVal: string;
  readonly onStylePropChange: (value: string) => void;
  readonly onStyleValChange: (value: string) => void;
}

export function StylesInspectorPane({
  element,
  running,
  readOnly,
  styleProp,
  styleVal,
  onStylePropChange,
  onStyleValChange,
}: StylesInspectorPaneProps) {
  const t = useT();
  const [styleFilter, setStyleFilter] = useState('');
  const [disabledInline, setDisabledInline] = useState<
    Record<string, Record<string, { readonly value: string; readonly important?: boolean }>>
  >({});

  const applyStyle = (event: FormEvent) => {
    event.preventDefault();
    if (readOnly || !running) return;
    const prop = styleProp.trim();
    if (!prop) return;
    const val = styleVal.trim();
    setDisabledInline((prev) => {
      const cur = prev[element.selector];
      if (!cur || !(prop in cur)) return prev;
      const nextMap = { ...cur };
      delete nextMap[prop];
      return { ...prev, [element.selector]: nextMap };
    });
    postToHost({
      type: 'browserEditElementStyle',
      payload: { selector: element.selector, property: prop, value: val },
    });
    onStylePropChange('');
    onStyleValChange('');
  };

  const toggleInlineDeclaration = (
    propName: string,
    currentValue: string,
    important: boolean,
    currentlyDisabled: boolean,
  ) => {
    if (readOnly || !running) return;
    if (currentlyDisabled) {
      const saved = disabledInline[element.selector]?.[propName];
      const restoreImportant = saved?.important ?? important;
      const restoreVal = restoreImportant ? `${currentValue} !important` : currentValue;
      setDisabledInline((prev) => {
        const cur = prev[element.selector];
        if (!cur) return prev;
        const nextMap = { ...cur };
        delete nextMap[propName];
        return { ...prev, [element.selector]: nextMap };
      });
      postToHost({
        type: 'browserEditElementStyle',
        payload: { selector: element.selector, property: propName, value: restoreVal },
      });
    } else {
      setDisabledInline((prev) => ({
        ...prev,
        [element.selector]: {
          ...(prev[element.selector] ?? {}),
          [propName]: { value: currentValue, ...(important ? { important: true } : {}) },
        },
      }));
      postToHost({
        type: 'browserEditElementStyle',
        payload: { selector: element.selector, property: propName, value: '' },
      });
    }
  };

  // 构建 Styles 面板的 element.style 声明列表（合并当前生效 + 本地临时勾选禁用的项）
  const cdpInlineRule = element.matchedRules?.find((r) => r.origin === 'inline');
  const activeInlineDecls = cdpInlineRule
    ? cdpInlineRule.declarations
    : parseInlineStyleDeclarations(element.inlineStyle);
  const disabledForEl = disabledInline[element.selector] ?? {};
  const mergedInlineDecls: BrowserCssDeclaration[] = [
    ...activeInlineDecls,
    ...Object.entries(disabledForEl)
      .filter(([name]) => !activeInlineDecls.some((d) => d.name.toLowerCase() === name.toLowerCase()))
      .map(([name, saved]): BrowserCssDeclaration => ({
        name,
        value: saved.value,
        ...(saved.important ? { important: true } : {}),
        disabled: true,
      })),
  ];

  const nonInlineRules: readonly BrowserCssRule[] = (element.matchedRules ?? []).filter(
    (rule) => rule.origin !== 'inline',
  );

  const styleQuery = styleFilter.trim().toLowerCase();
  const filteredInlineDecls = styleQuery
    ? mergedInlineDecls.filter(
        (d) => d.name.toLowerCase().includes(styleQuery) || d.value.toLowerCase().includes(styleQuery),
      )
    : mergedInlineDecls;

  const filteredMatchedRules = styleQuery
    ? nonInlineRules
        .map((rule) => {
          const selHit = rule.selector.toLowerCase().includes(styleQuery);
          const decls = selHit
            ? rule.declarations
            : rule.declarations.filter(
                (d) => d.name.toLowerCase().includes(styleQuery) || d.value.toLowerCase().includes(styleQuery),
              );
          return decls.length > 0 ? { ...rule, declarations: decls } : undefined;
        })
        .filter((r): r is BrowserCssRule => Boolean(r))
    : nonInlineRules;

  return (
    <>
      <div className="flex shrink-0 items-center gap-1 border-b border-line/50 bg-inset/35 px-1.5 py-1">
        <Input
          size="xs"
          value={styleFilter}
          onChange={(e) => setStyleFilter(e.target.value)}
          placeholder={t('wb.browser.elements.filterStyles')}
          aria-label={t('wb.browser.elements.filterStyles')}
          className="min-w-0 flex-1 bg-surface/80 font-mono text-micro"
        />
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="divide-y divide-line/50 font-mono text-caption" data-testid="devtools-styles-list">
          {/* 1. element.style 实时编辑区块 */}
          <div className="px-2 py-1.5">
            <div className="text-ink-2">
              <span className="text-ink">element.style</span>
              <span className="text-ink-3"> {'{'}</span>
            </div>

            {filteredInlineDecls.map((decl) => {
              const isDisabled = Boolean(decl.disabled);
              return (
                <div
                  key={`${decl.name}:${decl.value}`}
                  className={cn(
                    'group flex items-center gap-1.5 pl-3 leading-[18px]',
                    isDisabled && 'opacity-50',
                  )}
                >
                  <Checkbox
                    checked={!isDisabled}
                    disabled={!running || readOnly}
                    aria-label={`Toggle ${decl.name}`}
                    onCheckedChange={() =>
                      toggleInlineDeclaration(decl.name, decl.value, Boolean(decl.important), isDisabled)
                    }
                    className="size-3 shrink-0"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      onStylePropChange(decl.name);
                      onStyleValChange(decl.important ? `${decl.value} !important` : decl.value);
                    }}
                    className={cn(
                      'min-w-0 flex-1 truncate text-left hover:underline',
                      (isDisabled || decl.overridden) && 'line-through',
                    )}
                  >
                    <span className="text-dom-attr-name">{decl.name}</span>
                    <span className="text-ink-3">: </span>
                    <CssValueWithSwatch value={decl.value} />
                    {decl.important ? <span className="text-orange"> !important</span> : null}
                    <span className="text-ink-3">;</span>
                  </button>
                </div>
              );
            })}

            {/* 行内样式快速新增/修改表单 */}
            <form
              onSubmit={applyStyle}
              className="mt-1 flex items-center gap-1 pl-3"
              data-testid="devtools-style-form"
            >
              <Input
                size="xs"
                data-testid="devtools-style-prop"
                value={styleProp}
                onChange={(e) => onStylePropChange(e.target.value)}
                placeholder={t('wb.browser.inspectAddStyleProp')}
                disabled={!running || readOnly}
                className="min-w-0 flex-1 bg-surface/90 font-mono text-micro"
              />
              <Input
                size="xs"
                data-testid="devtools-style-val"
                value={styleVal}
                onChange={(e) => onStyleValChange(e.target.value)}
                placeholder={t('wb.browser.inspectAddStyleVal')}
                disabled={!running || readOnly}
                className="min-w-0 flex-1 bg-surface/90 font-mono text-micro"
              />
              <Button
                type="submit"
                size="xs"
                variant="secondary"
                disabled={!running || readOnly || !styleProp.trim()}
              >
                {t('wb.browser.inspectApplyStyle')}
              </Button>
            </form>

            <div className="text-ink-3">{'}'}</div>
          </div>

          {/* 2. CDP 匹配的 CSS 规则与继承规则 */}
          {filteredMatchedRules.map((rule, ruleIdx) => {
            const prevRule = ruleIdx > 0 ? filteredMatchedRules[ruleIdx - 1] : undefined;
            const showInheritedHeader =
              rule.origin === 'inherited' &&
              (prevRule?.origin !== 'inherited' || prevRule.inheritedFrom !== rule.inheritedFrom);
            const isUa = rule.origin === 'user-agent';
            return (
              <div key={`${rule.selector}-${rule.source ?? ruleIdx}-${ruleIdx}`}>
                {showInheritedHeader ? (
                  <div className="border-b border-line/40 bg-inset/75 px-2 py-0.5 font-sans text-micro text-ink-2">
                    {t('wb.browser.elements.inheritedFrom', rule.inheritedFrom ?? '')}
                  </div>
                ) : null}
                <div className={cn('px-2 py-1.5', isUa && 'bg-inset/25')}>
                  <div className="flex items-baseline justify-between gap-2">
                    <span className={cn('min-w-0 break-all', isUa ? 'text-ink-3' : 'text-ink')}>
                      {rule.selector}
                      <span className="text-ink-3"> {'{'}</span>
                    </span>
                    {rule.source ? (
                      <span className="shrink-0 text-micro text-ink-3 underline decoration-line" title={rule.source}>
                        {rule.source}
                      </span>
                    ) : null}
                  </div>
                  <div className="pl-3">
                    {rule.declarations.map((decl, declIdx) => (
                      <div
                        key={`${decl.name}-${declIdx}`}
                        className={cn(
                          'leading-[18px] break-all',
                          (decl.overridden || decl.disabled) && 'line-through opacity-55',
                        )}
                      >
                        <span className="text-dom-attr-name">{decl.name}</span>
                        <span className="text-ink-3">: </span>
                        <CssValueWithSwatch value={decl.value} />
                        {decl.important ? <span className="text-orange"> !important</span> : null}
                        <span className="text-ink-3">;</span>
                      </div>
                    ))}
                  </div>
                  <div className="text-ink-3">{'}'}</div>
                </div>
              </div>
            );
          })}

          {/* 3. 如果没有 CDP 匹配规则（如纯前端单测 mock），底部平滑展示关键计算样式 */}
          {nonInlineRules.length === 0 && Object.keys(element.computedStyles).length > 0 ? (
            <div className="px-2 py-1.5">
              <div className="mb-0.5 font-sans text-micro text-ink-3">{t('wb.browser.elements.computed')}</div>
              {Object.entries(element.computedStyles)
                .filter(([k, v]) => !styleQuery || k.toLowerCase().includes(styleQuery) || v.toLowerCase().includes(styleQuery))
                .map(([prop, val]) => (
                  <button
                    key={prop}
                    type="button"
                    onClick={() => {
                      onStylePropChange(prop);
                      onStyleValChange(val);
                    }}
                    className="flex w-full items-center justify-between gap-2 rounded px-1 py-0.5 text-left hover:bg-hover"
                  >
                    <span className="shrink-0 text-dom-attr-name">{prop}</span>
                    <span className="min-w-0 truncate text-ink">
                      <CssValueWithSwatch value={val} />
                    </span>
                  </button>
                ))}
            </div>
          ) : null}
        </div>
      </ScrollArea>
    </>
  );
}
