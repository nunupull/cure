/**
 * Built-in Interactive Leaf ("交互卡片") starter templates.
 * Kept in a zero-dependency module so importing templates never pulls `sucrase`
 * into the renderer's initial startup chunk.
 */

export interface WidgetTemplate {
  id: string;
  title: string;
  description: string;
  code: string;
  data: Record<string, unknown>;
}

export const WIDGET_TEMPLATES: readonly WidgetTemplate[] = [
  {
    id: 'budget-calc',
    title: '预算计算器（交互卡片）',
    description: '支持公式自动计算，数据实时保存在本地',
    data: { price: 120, qty: 3, total: '=round(price * qty, 2)' },
    code: `function App() {
  const [price, setPrice] = useCureField('price', 120);
  const [qty, setQty] = useCureField('qty', 3);
  const total = useCureComputed('total', 360);

  return (
    <div className="col">
      <div className="between">
        <span className="muted">单价（元）</span>
        <input type="number" value={price} style={{ width: '96px' }}
          onChange={(e) => setPrice(Number(e.target.value) || 0)} />
      </div>
      <div className="col" style={{ gap: '4px' }}>
        <div className="between">
          <span className="muted">数量</span>
          <strong>{qty}</strong>
        </div>
        <input type="range" min="1" max="50" value={qty}
          onChange={(e) => setQty(Number(e.target.value))} />
      </div>
      <div className="card between">
        <span className="muted">合计（=price * qty）</span>
        <span className="kpi">{total}</span>
      </div>
    </div>
  );
}`
  },
  {
    id: 'counter',
    title: '计数与目标进度（交互卡片）',
    description: '轻量持久化计数器与可视化进度条',
    data: { count: 2, goal: 10 },
    code: `function App() {
  const [count, setCount] = useCureField('count', 0);
  const [goal, setGoal] = useCureField('goal', 10);
  const pct = Math.min(100, Math.round((Number(count) / Math.max(1, Number(goal))) * 100));

  return (
    <div className="col">
      <div className="between">
        <span className="kpi">{count} <span className="muted">/ {goal}</span></span>
        <div className="row">
          <button onClick={() => setCount(Math.max(0, Number(count) - 1))}>-1</button>
          <button className="primary" onClick={() => setCount(Number(count) + 1)}>+1</button>
        </div>
      </div>
      <div style={{ height: '7px', borderRadius: '999px', background: 'var(--wash-hover)', overflow: 'hidden' }}>
        <div style={{ width: pct + '%', height: '100%', background: 'var(--accent-seal)', transition: 'width 180ms ease' }} />
      </div>
      <div className="between muted">
        <span>完成度 {pct}%</span>
        <button style={{ padding: '2px 8px', fontSize: '11px' }} onClick={() => setCount(0)}>归零</button>
      </div>
    </div>
  );
}`
  },
  {
    id: 'pomodoro',
    title: '番茄专注钟（交互卡片）',
    description: '25 分钟专注计时器，完全离线运行于沙箱',
    data: { minutes: 25 },
    code: `function App() {
  const [minutes] = useCureField('minutes', 25);
  const [left, setLeft] = useState(Number(minutes) * 60);
  const [running, setRunning] = useState(false);

  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => {
      setLeft((s) => (s > 0 ? s - 1 : 0));
    }, 1000);
    return () => clearInterval(id);
  }, [running]);

  const mm = String(Math.floor(left / 60)).padStart(2, '0');
  const ss = String(left % 60).padStart(2, '0');

  return (
    <div className="col" style={{ alignItems: 'center', padding: '6px 0' }}>
      <div className="kpi" style={{ fontSize: '34px' }}>{mm}:{ss}</div>
      <div className="row">
        <button className="primary" onClick={() => setRunning((r) => !r)}>
          {running ? '暂停' : '开始专注'}
        </button>
        <button onClick={() => { setRunning(false); setLeft(Number(minutes) * 60); }}>
          重置
        </button>
      </div>
    </div>
  );
}`
  }
];
