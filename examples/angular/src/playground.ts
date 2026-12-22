import "zone.js";
import "@angular/compiler";
import {
  AfterViewInit,
  Component,
  ElementRef,
  OnDestroy,
  ViewChild,
} from "@angular/core";
import { bootstrapApplication } from "@angular/platform-browser";
import { mountSdkExample } from "../../shared/src/playground";

@Component({
  selector: "tracera-example",
  standalone: true,
  template: '<div #host></div>',
})
class ExampleComponent implements AfterViewInit, OnDestroy {
  @ViewChild("host", { static: true })
  host!: ElementRef<HTMLElement>;

  private cleanup?: () => void;

  ngAfterViewInit(): void {
    this.cleanup = mountSdkExample(
      "angular",
      {
        reportRoute: (client, route) =>
          client.reportPageView({
            route,
            attributes: { framework: "angular" },
          }),
      },
      this.host.nativeElement,
    );
  }

  ngOnDestroy(): void {
    this.cleanup?.();
  }
}

void bootstrapApplication(ExampleComponent);
