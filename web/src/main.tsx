import { render } from 'preact';
import './styles.css';
import { initToken } from './auth';
import { registerServiceWorker } from './offline';
import { Welcome } from './ui/Welcome';

initToken();
registerServiceWorker();

if (location.pathname.replace(/\/+$/, '') === '/welcome') {
  document.documentElement.classList.add('page');
  document.title = 'Corduroy';
  render(<Welcome />, document.getElementById('ui')!);
} else {
  void import('./mapApp').then((m) => m.startMap());
}
