/*
 * The page an example runs on - the web twin of the Android app's ExampleHost and the NativeScript
 * one (demo-snippets/svelte/examples/host.ts), so an example file reads as map code alone.
 */

/** Builds the host over `root`, which holds the map canvas; controls and caption are added to it. */
export function createHost(root, map) {
  const bar = element('div', 'example-controls', root);
  const caption = element('div', 'example-caption', root);
  caption.hidden = true;

  const sliders = new Map();

  return {
    map,
    /** The element over the map, for an example that brings its own controls. */
    root,
    caption(text) {
      caption.textContent = text;
      caption.hidden = !text;
    },
    button(label, action) {
      element('button', '', bar, label).addEventListener('click', () => action());
    },
    toggle(label, on, action) {
      const button = element('button', on ? 'on' : '', bar, label);
      button.addEventListener('click', () => {
        on = !on;
        button.className = on ? 'on' : '';
        action(on);
      });
    },
    /** One button per option, the chosen one lit; `action` gets the option's index. */
    choice(options, selected, action) {
      const buttons = options.map((label, index) => element('button', index === selected ? 'on' : '', bar, label));
      buttons.forEach((button, index) =>
        button.addEventListener('click', () => {
          buttons.forEach((other) => (other.className = other === button ? 'on' : ''));
          action(index);
        }),
      );
    },
    slider(label, min, max, value, action, format = (number) => number.toFixed(2)) {
      const row = element('label', 'example-slider', bar);
      const text = element('span', '', row);
      const input = element('input', '', row);
      Object.assign(input, { type: 'range', min, max, step: (max - min) / 200, value });
      const show = () => (text.textContent = `${label} ${format(Number(input.value))}`);
      show();
      sliders.set(label, { input, show });
      input.addEventListener('input', () => {
        show();
        action(Number(input.value));
      });
    },
    /** Moves the slider with that label, for a value that changes by itself: a clock. Does not call its action. */
    setSlider(label, value) {
      const slider = sliders.get(label);
      if (slider) {
        slider.input.value = value;
        slider.show();
      }
    },
    after(millis, action) {
      setTimeout(action, millis);
    },
  };
}

function element(tag, className, parent, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text) {
    node.textContent = text;
  }
  parent.appendChild(node);
  return node;
}
