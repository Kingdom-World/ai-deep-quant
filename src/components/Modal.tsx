// ─────────────────────────────────────────────────────────────
// 对话框外壳（全站模态弹窗共用）
//
//   为什么要有它：此前的弹窗是一个 fixed 遮罩 div + onClick，缺四样对键盘 / 读屏用户
//   至关重要的东西——对话框语义、焦点圈定、背景滚动锁定、关闭后焦点归位。
//   键盘用户 Tab 出弹窗后焦点会掉到看不见的背景里，Esc 也只在碰巧聚焦时才生效。
//
//   实现按 WAI-ARIA APG「Modal Dialog」模式：
//     · 打开：焦点移入对话框（已带 autoFocus 的控件自行就位，否则落到第一个可聚焦控件）
//     · Tab / Shift+Tab 在对话框内循环，不漏到背景
//     · Esc 关闭；点击遮罩关闭
//     · 关闭：焦点回到打开前的元素（通常是触发按钮）
//     · 打开期间 <body> 加 .dsh-scroll-lock（见 index.css）
//
//   沿用项目惯例：内联样式 + theme 令牌，不引入 UI 依赖。
// ─────────────────────────────────────────────────────────────
import { useEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import { theme } from '../lib/theme';

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

function focusables(panel: HTMLElement): HTMLElement[] {
  // getClientRects 为空 ⇒ 不可见（display:none 等），不该被 Tab 到
  return Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.getClientRects().length > 0);
}

export default function Modal({
  label,
  onClose,
  children,
  width,
  maxHeight,
  panelStyle,
  zIndex = 300,
}: {
  /** 无障碍名称（与对话框的可见标题一致即可） */
  label: string;
  onClose: () => void;
  children: ReactNode;
  width?: number;
  /** 内容很高时在对话框内部滚动，而不是让对话框超出视口 */
  maxHeight?: string;
  /** 覆盖面板默认样式（如 theme.glass 的 16px 内边距） */
  panelStyle?: CSSProperties;
  zIndex?: number;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  // onClose 常是父组件的内联箭头函数（每次渲染都是新引用）：经 ref 转接，
  // 否则 effect 会因它反复重跑——重跑等于每次渲染都把焦点抢回第一个控件
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const prevFocus = document.activeElement as HTMLElement | null;
    document.body.classList.add('dsh-scroll-lock');

    const panel = panelRef.current;
    if (panel && !panel.contains(document.activeElement)) {
      (focusables(panel)[0] ?? panel).focus();
    }

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key !== 'Tab' || !panel) return;
      const items = focusables(panel);
      const active = document.activeElement;
      if (items.length === 0 || active === panel) {
        e.preventDefault();
        (items[0] ?? panel).focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);

    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.classList.remove('dsh-scroll-lock');
      if (prevFocus && document.contains(prevFocus)) prevFocus.focus();
    };
  }, []);

  return (
    // 遮罩用 margin:auto 居中（而不是 align/justify:center）：
    // 内容高过视口时，auto 外边距会让它从顶部开始、整体可滚动；center 会把上半截顶出可视区且滚不到
    <div
      onClick={() => onClose()}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex,
        display: 'flex',
        padding: 16,
        overflowY: 'auto',
        backgroundColor: 'rgba(4,8,16,0.66)',
        backdropFilter: 'blur(4px)',
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        style={{
          ...theme.glass,
          width,
          maxWidth: '100%',
          maxHeight,
          overflowY: maxHeight ? 'auto' : undefined,
          // 面板自身可聚焦（Tab 无处可去时的落点）；是否显示焦点环由全局 :focus-visible 决定
          margin: 'auto',
          position: 'relative',
          ...panelStyle,
        }}
      >
        {children}
      </div>
    </div>
  );
}
