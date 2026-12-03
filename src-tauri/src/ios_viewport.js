
if (window === window.top) {
  // This runs before the parser necessarily reaches the viewport declaration.
  const updateViewport = () => {
    const viewport = document.querySelector('meta[name="viewport"]');
    if (!viewport) return false;
    const directives = viewport.content.split(',').map(directive => directive.trim())
      .filter(directive => directive && !/^(maximum-scale|user-scalable)\s*=/i.test(directive));
    viewport.content = [...directives, 'maximum-scale=1', 'user-scalable=no'].join(', ');
    return true;
  };
  if (!updateViewport()) {
    const observer = new MutationObserver(() => {
      if (updateViewport()) observer.disconnect();
    });
    observer.observe(document, { childList: true, subtree: true });
    document.addEventListener('DOMContentLoaded', () => observer.disconnect(), { once: true });
  }
}
