import { churn } from './lib/store-churn.ts';

export default churn(256, { slow: true, timeout: 900 });
