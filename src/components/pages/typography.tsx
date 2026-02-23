import { Link } from "wouter-preact"

export default function TypographyPage() {
  return (
    <>
      <h1>Hero Title</h1>
      <h2>Hero h2</h2>
      <h3>This is h3</h3>
      <h4>This is h4</h4>
      <h5>This is h5</h5>
      <h6>This is h6</h6>
      <Link to="#">Linkin park</Link>
      <p>
        And here goes the paragraph yall. And here goes the
        paragraph yall. And here goes the paragraph yall.
      </p>
      <ul>
        <li>Item 1</li>
        <li>
          <b>Strong Item 2</b>
        </li>
        <li>
          <i>Italic Item 2</i>
        </li>
      </ul>

      <p>
        <mark>Marked text</mark>
      </p>

      <p>
        <del>Something is no longer</del>
      </p>

      <ol>
        <li>Item 1</li>
        <li>
          <b>Strong Item 2</b>
        </li>
        <li>
          <i>Italic Item 2</i>
        </li>
      </ol>

      <div>
        <blockquote>
          <p>
            The individual has always had to struggle to keep from
            being overwhelmed by the tribe. If you try it, you will
            be lonely often, and sometimes frightened. But no price
            is too high to pay for the privilege of owning yourself.
          </p>
        </blockquote>
        <p>
          <cite>- Friedrich Nietzsche</cite>
        </p>
      </div>

      <p>
        In python we say <code>print("hi")</code> and in C{" "}
        <code>...</code>
      </p>

      <pre>
        The individual has always had to struggle to keep from being
        overwhelmed by the tribe. If you try it, you will be lonely
        often, and sometimes frightened. But no price is too high to
        pay for the privilege of owning yourself.
      </pre>
    </>
  )
}
