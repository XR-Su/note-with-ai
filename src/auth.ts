import { broadcastResponseToMainFrame } from '@azure/msal-browser/redirect-bridge';

void broadcastResponseToMainFrame().catch(() => {
  const message = document.getElementById('auth-message');
  if (message) message.textContent = '登录回调未完成。请关闭此窗口，回到小日子重新登录。';
});
