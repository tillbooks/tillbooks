import { CreditorPayments } from './CreditorPayments';
import { withKreditorenNav } from '../../components/KreditorenNav';

// UI pass 25.11.2026 (area 7): the Kreditoren strip on top of the route, the surface itself untouched.
export default withKreditorenNav(CreditorPayments);
export { CreditorPayments };
