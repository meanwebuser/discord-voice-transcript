import dotenv from 'dotenv';
import { configureGlobalProxy } from './networkProxy';

dotenv.config();
configureGlobalProxy({});

// eslint-disable-next-line import/first
import { connect } from './bot';

connect();
