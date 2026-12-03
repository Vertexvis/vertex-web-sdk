// eslint-disable-next-line @typescript-eslint/no-unused-vars
import { FunctionalComponent, h } from '@stencil/core';
import { kebabCase } from 'change-case';
import classNames from 'classnames';

interface MeasurementDetailsEntryProps {
  label: string;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
}

export const MeasurementDetailsEntry: FunctionalComponent<
  MeasurementDetailsEntryProps
> = ({ label, ...props }, children) => {
  return (
    <div {...props} class="measurement-details-entry">
      <div
        class={classNames('measurement-details-entry-label', kebabCase(label))}
      >
        {label}:
      </div>
      {children}
    </div>
  );
};
