import { churn } from './lib/store-churn.ts';

export default churn(400, { slow: true, timeout: 900 });
