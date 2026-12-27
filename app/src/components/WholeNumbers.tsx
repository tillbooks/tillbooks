/** A document number in running text (letters, digits and hyphens, a digit on the far side of a hyphen), or a range of two. */
const ONE = '[A-Z]{1,3}-(?:\\d+-)*\\d+';
const NUMBER = new RegExp(`(${ONE}(?: (?:bis|to) ${ONE})?)`);

/** Running text whose document numbers never break at their hyphens, nor a range between its two numbers. */
export function WholeNumbers({ text }: { text: string }) {
  return (
    <>
      {text.split(NUMBER).map((part, i) =>
        i % 2 === 1 ? (
          <span key={i} className="whole-number">
            {part}
          </span>
        ) : (
          part
        ),
      )}
    </>
  );
}
