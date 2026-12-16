const assert = require('node:assert/strict');

// Check before Playwright can scroll the action into view for a click.
module.exports = async function firstScreen(page, id) {
  const action = page.locator(`#${id}`);
  assert.equal(await action.count(), 1, `${id} must be unique`);
  await action.waitFor({state: 'visible'});
  const result = await action.evaluate(button => {
    const {left, right, top, bottom, height} = button.getBoundingClientRect();
    const root = document.documentElement;
    return {left, right, top, bottom, height, width: root.clientWidth, scrollY,
      fits: root.scrollWidth <= root.clientWidth && left >= 0 && right <= root.clientWidth &&
        top >= 0 && bottom <= innerHeight && height >= 44 &&
        [0.15, 0.5, 0.85].every(fraction =>
          button.contains(document.elementFromPoint((left + right) / 2, top + height * fraction)))};
  });
  assert(result.fits, `${id}: ${JSON.stringify(result)}`);
  console.log(id, result.width, Math.round(result.top), Math.round(result.height));
};
