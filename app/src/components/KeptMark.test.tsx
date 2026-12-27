import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';

import { I18nProvider } from '../i18n';
import { useKept, useKeptForm } from '../lib/useKeptForm';
import { AccountCombobox } from './AccountCombobox';
import { DetailDrawer } from './DetailDrawer';
import { Select } from './Select';

const PLACES = [{ value: 'p1', label: 'Keller' }, { value: 'p2', label: 'Dachboden' }];
const ACCOUNTS = [{ id: 'a1', number: '6500', name: 'Büromaterial' }];

function Form({ places, accounts }: { places: typeof PLACES; accounts: typeof ACCOUNTS }) {
  const kept = useKeptForm('ws_1', 'demo.choice');
  const [place, setPlace] = useKept(kept, 'place', '');
  const [account, setAccount] = useKept(kept, 'account', '');
  return (
    <DetailDrawer open title="Neu" closeLabel="Zu" onClose={() => undefined} kept={kept}>
      <Select value={place} onChange={setPlace} options={places} ariaLabel="Ort" placeholder="Ort wählen" />
      <AccountCombobox ariaLabel="Konto" accounts={accounts} value={account} onChange={setAccount} placeholder="Konto wählen" noMatchLabel="Nichts" />
    </DetailDrawer>
  );
}
const show = (places: typeof PLACES, accounts: typeof ACCOUNTS) => render(<I18nProvider><Form places={places} accounts={accounts} /></I18nProvider>);

it('a choice that has left its list says so, where the field would look empty and still be sent', async () => {
  const page = show(PLACES, ACCOUNTS);
  expect(screen.getByLabelText('Ort')).toHaveTextContent('Ort wählen');
  await userEvent.click(screen.getByLabelText('Ort'));
  await userEvent.click(await screen.findByRole('option', { name: 'Dachboden' }));
  await userEvent.click(screen.getByLabelText('Konto'));
  await userEvent.click(await screen.findByRole('option', { name: /6500/ }));
  page.unmount();

  const again = show(PLACES, ACCOUNTS);
  expect(screen.getByLabelText('Ort')).toHaveTextContent('Dachboden');
  again.unmount();

  show(PLACES.slice(0, 1), []);
  expect(screen.getByLabelText('Ort')).toHaveTextContent('Nicht in der Liste');
  expect(screen.getByLabelText('Konto')).toHaveAttribute('placeholder', 'Nicht in der Liste');
});
