/** The tabs of a record: a person moves and hides them; one that is not built or not allowed is never handed in. */
import type { ReactNode } from 'react';

import { useI18n } from '../../i18n';
import { OverflowMenu } from '../OverflowMenu';
import { Tabs } from '../Tabs';
import { tabsOf, type TabOrder } from './arrangement';

export interface WorkspaceTabsProps {
  tabs: readonly { id: string; label: string }[];
  fixed?: string;
  value: TabOrder;
  activeId: string;
  label: string;
  onOpen: (id: string) => void;
  onMove: (id: string, by: number) => void;
  onShow: (id: string, on: boolean) => void;
  onReset: () => void;
  children: ReactNode;
}

export function WorkspaceTabs({ tabs, fixed, value, activeId, label, onOpen, onMove, onShow, onReset, children }: WorkspaceTabsProps) {
  const { t } = useI18n();
  const { all, shown } = tabsOf(value, { tabs: tabs.map((x) => x.id), ...(fixed === undefined ? {} : { fixedTab: fixed }) });
  const word = (id: string): string => tabs.find((x) => x.id === id)!.label;
  return (
    <Tabs
      look="line"
      label={label}
      tabs={shown.map((id) => ({ id, label: word(id) }))}
      activeId={shown.includes(activeId) ? activeId : shown[0]!}
      onChange={onOpen}
      onMove={onMove}
      end={(noRoom) => (
        <OverflowMenu
          label={t('arrange.tabs.menu')}
          dense
          items={[
            ...noRoom.map((id) => ({ key: `open-${id}`, label: word(id), onSelect: () => onOpen(id) })),
            ...all.map((id, i) => ({ key: id, label: word(id), checked: shown.includes(id), toggle: true, stay: true, rule: i === 0 && noRoom.length > 0, disabled: id === fixed, onSelect: () => onShow(id, !shown.includes(id)) })),
            { key: 'reset', label: t('arrange.reset'), rule: true, disabled: value.order.length + value.hidden.length === 0, onSelect: onReset },
          ]}
        />
      )}
    >
      {children}
    </Tabs>
  );
}
