import { Fragment } from 'react';
import './connectors.css';

/** A command wraps between its parts and after a path separator, so a long path breaks where a reader expects (ONL-3563). */
export function PathText({ text }: { text: string }): React.JSX.Element {
  return <>{text.split(/(\s+)/u).map((word, index) => /^\s+$/u.test(word) ? <Fragment key={index}>{word}</Fragment> : <span className="chat-project-connector-word" key={index}>{word.split(/(?<=[/\\])/u).map((part, partIndex) => <Fragment key={partIndex}>{part}<wbr /></Fragment>)}</span>)}</>;
}
