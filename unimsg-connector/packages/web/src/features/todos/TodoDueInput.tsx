import { DatePicker, Grid, Input } from 'antd';
import dayjs, { type Dayjs } from 'dayjs';

export function TodoDueInput({ id, label, value, onChange, placeholder }: {
  id?: string;
  label?: string;
  value: Dayjs | null;
  onChange: (value: Dayjs | null) => void;
  placeholder: string;
}) {
  const { xs } = Grid.useBreakpoint();

  if (xs) {
    return (
      <Input
        id={id}
        aria-label={label}
        type="datetime-local"
        value={value?.format('YYYY-MM-DDTHH:mm') ?? ''}
        onChange={(event) => {
          const next = dayjs(event.target.value);
          onChange(next.isValid() ? next : null);
        }}
      />
    );
  }

  return (
    <DatePicker
      id={id}
      aria-label={label}
      value={value}
      onChange={onChange}
      showTime={{ format: 'HH:mm' }}
      format="YYYY-MM-DD HH:mm"
      placeholder={placeholder}
      style={{ width: '100%' }}
    />
  );
}
