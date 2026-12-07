import { MONTH_NAMES } from '../lib/period';

interface YearMonthNavigatorProps {
  years: number[];
  selectedYear: number;
  selectedMonth: number;
  monthCounts: number[];
  onYearChange: (year: number) => void;
  onMonthChange: (month: number) => void;
}

export function YearMonthNavigator({
  years,
  selectedYear,
  selectedMonth,
  monthCounts,
  onYearChange,
  onMonthChange
}: YearMonthNavigatorProps) {
  return (
    <div className="card" style={{ padding: '14px 18px', marginBottom: '20px' }}>
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '10px', marginBottom: '12px', paddingBottom: '10px', borderBottom: '1px solid var(--color-border)' }}>
        <span style={{ fontSize: '0.8rem', fontWeight: 700, color: 'var(--color-text-muted)', textTransform: 'uppercase' }}>Exercice :</span>
        <div style={{ display: 'flex', gap: '4px', background: 'var(--color-surface-alt)', padding: '3px', borderRadius: 'var(--radius-md)' }}>
          {years.map(year => (
            <button
              key={year}
              type="button"
              onClick={() => onYearChange(year)}
              style={{
                padding: '4px 12px',
                fontSize: '0.85rem',
                fontWeight: 700,
                border: 'none',
                borderRadius: 'var(--radius-sm)',
                cursor: 'pointer',
                background: selectedYear === year ? 'var(--color-primary)' : 'transparent',
                color: selectedYear === year ? '#ffffff' : 'var(--color-text)',
                transition: 'all 0.15s ease'
              }}
            >
              {year}
            </button>
          ))}
        </div>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(75px, 1fr))', gap: '6px' }}>
        {MONTH_NAMES.map((name, index) => {
          const month = index + 1;
          const isSelected = selectedMonth === month;
          const count = monthCounts[index] || 0;
          return (
            <button
              key={name}
              type="button"
              onClick={() => onMonthChange(month)}
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                padding: '8px 4px',
                borderRadius: 'var(--radius-md)',
                border: isSelected ? '1.5px solid var(--color-primary)' : '1px solid var(--color-border)',
                background: isSelected ? 'rgba(60, 125, 175, 0.1)' : 'var(--color-surface)',
                cursor: 'pointer',
                transition: 'all 0.15s ease'
              }}
            >
              <span style={{ fontSize: '0.8rem', fontWeight: isSelected ? 700 : 500, color: isSelected ? 'var(--color-primary)' : 'var(--color-text)' }}>
                {name}
              </span>
              <span style={{
                fontSize: '10px',
                marginTop: '3px',
                padding: '1px 6px',
                borderRadius: '10px',
                fontWeight: 600,
                background: count > 0 ? (isSelected ? 'var(--color-primary)' : 'var(--color-surface-alt)') : 'transparent',
                color: count > 0 ? (isSelected ? '#fff' : 'var(--color-text-muted)') : 'var(--color-text-muted)'
              }}>
                {count > 0 ? count : '-'}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
