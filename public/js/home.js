// Add a subtle entrance as meaningful sections come into view, without hiding content.
(() => {
  if (!('IntersectionObserver' in window) || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      entry.target.classList.add('home-enter');
      observer.unobserve(entry.target);
    }
  }, { threshold: 0.08 });
  document.querySelectorAll('.home-heading, .home-benefit, .product-template, .plan-box, .home-industry-links, .home-faq-list').forEach(element => observer.observe(element));
})();
